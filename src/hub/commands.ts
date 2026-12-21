import { formatDuration, parseDuration } from "../core/duration.js";
import { escapeHtml } from "../core/format.js";
import type { Logger } from "../core/logger.js";
import type { PromptRecord } from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type { TelegramClient } from "../telegram/client.js";
import type { HubEventBus } from "./events.js";

const COMMAND_PATTERN =
  /^\/(?<cmd>[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+(?<args>.*))?$/su;

const KNOWN_OWNER_COMMANDS = new Set([
  "ping",
  "status",
  "pending",
  "cancel",
  "mute",
  "unmute",
  "history",
  "leave",
  "help",
  "start",
]);

export const isKnownOwnerCommand = (text: string): boolean => {
  const match = COMMAND_PATTERN.exec(text.trim());
  const cmd = match?.groups?.cmd?.toLowerCase();
  return cmd !== undefined && KNOWN_OWNER_COMMANDS.has(cmd);
};

export interface CommandContext {
  readonly chatId: number;
  readonly startedAtMs: number;
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly events: HubEventBus;
  readonly logger: Logger;
  readonly markPromptCancelledOnTelegram: (
    prompt: PromptRecord
  ) => Promise<void>;
}

export const buildHelpHtml = (): string =>
  [
    "<b>Pulsegram Commands</b>",
    "• <code>/ping</code> (or <code>/status</code>) — daemon health, uptime &amp; your pending prompts",
    "• <code>/pending</code> — list your pending interactive prompts",
    "• <code>/cancel &lt;id|all&gt;</code> — cancel one or all of your pending prompts",
    "• <code>/mute &lt;duration&gt;</code> — mute non-critical alerts for you (e.g. <code>/mute 30m</code>)",
    "• <code>/unmute</code> — resume your alerts immediately",
    "• <code>/history [n]</code> — show your last N messages (default 5, max 20)",
    "• <code>/leave</code> — unregister your account from this bot",
    "• <code>/help</code> — show this command reference",
  ].join("\n");

const handlePing = async (ctx: CommandContext): Promise<void> => {
  const uptime = formatDuration(Date.now() - ctx.startedAtMs);
  const pending = ctx.repos.countPendingPrompts(ctx.chatId);
  const mutedUntil = ctx.repos.getReceiverMutedUntil(ctx.chatId);
  const muteNote =
    mutedUntil !== null && mutedUntil > Date.now()
      ? `\nMuted for ${formatDuration(mutedUntil - Date.now())}`
      : "";

  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `<b>Pong!</b>\nUptime: <code>${uptime}</code>\nYour pending prompts: <code>${String(pending)}</code>${muteNote}`,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handlePending = async (ctx: CommandContext): Promise<void> => {
  const pending = ctx.repos.listPrompts({
    chatId: ctx.chatId,
    status: "pending",
    limit: 20,
  });
  if (pending.length === 0) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "No pending prompts.",
      parseMode: "HTML",
    });
    return;
  }

  const nowMs = Date.now();
  const lines = pending.map((p) => {
    const preview = p.text.length > 60 ? `${p.text.slice(0, 57)}...` : p.text;
    const src = p.source === null ? "" : ` [${escapeHtml(p.source)}]`;
    const exp =
      p.expiresAt === null
        ? "no expiry"
        : `expires in ${formatDuration(Math.max(0, p.expiresAt - nowMs))}`;
    return `• <code>${escapeHtml(p.shortId)}</code>${src} — ${escapeHtml(preview)} (<i>${exp}</i>)`;
  });

  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `<b>Pending Prompts (${String(pending.length)})</b>\n${lines.join("\n")}`,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handleCancel = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  const target = rawArgs.trim();
  if (target.length === 0) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "Usage: <code>/cancel &lt;shortId|promptId|all&gt;</code>",
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  if (target.toLowerCase() === "all") {
    const cancelled = ctx.repos.cancelAllPendingPrompts({ chatId: ctx.chatId });
    await Promise.all(
      cancelled.map(async (prompt) => {
        ctx.events.emit("prompt.updated", prompt);
        await ctx.markPromptCancelledOnTelegram(prompt);
      })
    );
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: `Cancelled <b>${String(cancelled.length)}</b> pending prompt(s).`,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  const cancelled = ctx.repos.cancelPromptIfPending(target, {
    chatId: ctx.chatId,
  });
  if (cancelled === null) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: `No pending prompt found matching <code>${escapeHtml(target)}</code>.`,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  ctx.events.emit("prompt.updated", cancelled);
  await ctx.markPromptCancelledOnTelegram(cancelled);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `Cancelled prompt <code>${escapeHtml(cancelled.shortId)}</code>.`,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handleMute = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  const arg = rawArgs.trim();
  if (arg.length === 0) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "Usage: <code>/mute &lt;duration&gt;</code> (e.g. <code>/mute 30m</code>, <code>/mute 2h</code>)",
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  let durationMs: number;
  try {
    durationMs = parseDuration(arg);
  } catch {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: `Invalid duration <code>${escapeHtml(arg)}</code>. Try <code>30m</code> or <code>2h</code>.`,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  if (durationMs <= 0) {
    ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "Alerts unmuted.",
      parseMode: "HTML",
    });
    return;
  }

  const mutedUntil = Date.now() + durationMs;
  ctx.repos.setReceiverMutedUntil(ctx.chatId, mutedUntil);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `Muted non-critical alerts for <b>${formatDuration(durationMs)}</b>. Critical alerts will still be delivered.`,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handleUnmute = async (ctx: CommandContext): Promise<void> => {
  ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: "Alerts unmuted.",
    parseMode: "HTML",
  });
};

const handleHistory = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  const trimmed = rawArgs.trim();
  let count = 5;
  if (trimmed.length > 0) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      count = Math.min(20, parsed);
    }
  }

  const recent = ctx.repos.listMessages({ chatId: ctx.chatId, limit: count });
  if (recent.length === 0) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "No message history yet.",
      parseMode: "HTML",
    });
    return;
  }

  const lines = recent.map((m) => {
    const dir = m.direction === "inbound" ? "<-" : "->";
    const text = (m.text ?? "[media]").replaceAll("\n", " ");
    const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
    return `${dir} ${escapeHtml(preview)}`;
  });

  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `<b>Recent History (${String(recent.length)})</b>\n${lines.join("\n")}`,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handleLeave = async (ctx: CommandContext): Promise<void> => {
  const result = ctx.repos.removeReceiver(ctx.chatId);
  await Promise.all(
    result.cancelledPrompts.map(async (prompt) => {
      ctx.events.emit("prompt.updated", prompt);
      await ctx.markPromptCancelledOnTelegram(prompt);
    })
  );
  if (result.removed) {
    ctx.events.emit("receiver.removed", { userId: ctx.chatId });
  }
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: "You have been unregistered. Send /start to register again.",
    parseMode: "HTML",
  });
};

/**
 * Handles registered receiver slash commands. Returns true if the message was a slash command.
 */
export const handleOwnerCommand = async (
  text: string,
  ctx: CommandContext
): Promise<boolean> => {
  const match = COMMAND_PATTERN.exec(text.trim());
  const cmd = match?.groups?.cmd?.toLowerCase();
  if (cmd === undefined) {
    return false;
  }
  const args = match?.groups?.args ?? "";

  switch (cmd) {
    case "ping":
    case "status": {
      await handlePing(ctx);
      return true;
    }
    case "pending": {
      await handlePending(ctx);
      return true;
    }
    case "cancel": {
      await handleCancel(ctx, args);
      return true;
    }
    case "mute": {
      await handleMute(ctx, args);
      return true;
    }
    case "unmute": {
      await handleUnmute(ctx);
      return true;
    }
    case "history": {
      await handleHistory(ctx, args);
      return true;
    }
    case "leave": {
      await handleLeave(ctx);
      return true;
    }
    case "start": {
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: `You are already registered!\n\n${buildHelpHtml()}`,
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
      return true;
    }
    case "help": {
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: buildHelpHtml(),
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
      return true;
    }
    default: {
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: `Unknown command <code>/${escapeHtml(cmd)}</code>. Send /help for available commands.`,
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
      return true;
    }
  }
};
