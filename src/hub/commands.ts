import { formatDuration, parseDuration } from "../core/duration.js";
import { escapeHtml } from "../core/format.js";
import type { Logger } from "../core/logger.js";
import type { PromptRecord } from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import { encodeCommandCallback } from "../telegram/callback.js";
import type { CommandCallbackAction } from "../telegram/callback.js";
import type { TelegramClient } from "../telegram/client.js";
import { TelegramApiError } from "../telegram/errors.js";
import type {
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  ReplyKeyboardMarkup,
  TelegramBotCommand,
  TelegramCallbackQuery,
} from "../telegram/types.js";
import type { HubEventBus } from "./events.js";

const COMMAND_PATTERN =
  /^\/(?<cmd>[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+(?<args>.*))?$/su;

const MAX_PENDING_CANCEL_BUTTONS = 10;

const MENU_BUTTON_LABELS = {
  status: "📊 Status",
  pending: "📋 Pending",
  mute: "🔕 Mute",
  unmute: "🔔 Unmute",
  history: "🕘 History",
  leave: "🚪 Leave",
} as const;

const MENU_BUTTON_TO_CMD = new Map<string, string>([
  [MENU_BUTTON_LABELS.status, "status"],
  [MENU_BUTTON_LABELS.pending, "pending"],
  [MENU_BUTTON_LABELS.mute, "mute"],
  [MENU_BUTTON_LABELS.unmute, "unmute"],
  [MENU_BUTTON_LABELS.history, "history"],
  [MENU_BUTTON_LABELS.leave, "leave_prompt"],
]);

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
  "menu",
]);

export const DEFAULT_BOT_COMMANDS: readonly TelegramBotCommand[] = [
  { command: "start", description: "Open menu or register" },
];

export const buildMainReplyKeyboard = (): ReplyKeyboardMarkup => ({
  keyboard: [
    [{ text: MENU_BUTTON_LABELS.status }, { text: MENU_BUTTON_LABELS.pending }],
    [{ text: MENU_BUTTON_LABELS.mute }, { text: MENU_BUTTON_LABELS.unmute }],
    [{ text: MENU_BUTTON_LABELS.history }, { text: MENU_BUTTON_LABELS.leave }],
  ],
  is_persistent: true,
  resize_keyboard: true,
  input_field_placeholder: "Choose a command or reply...",
});

export interface ParsedOwnerCommand {
  readonly cmd: string;
  readonly args: string;
  readonly fromButton: boolean;
}

export const resolveCommandFromText = (
  text: string
): ParsedOwnerCommand | null => {
  const trimmed = text.trim();
  const buttonCmd = MENU_BUTTON_TO_CMD.get(trimmed);
  if (buttonCmd !== undefined) {
    return { cmd: buttonCmd, args: "", fromButton: true };
  }
  const match = COMMAND_PATTERN.exec(trimmed);
  const cmd = match?.groups?.cmd?.toLowerCase();
  if (cmd === undefined) {
    return null;
  }
  return { cmd, args: match?.groups?.args ?? "", fromButton: false };
};

export const isKnownOwnerCommand = (text: string): boolean => {
  const parsed = resolveCommandFromText(text);
  if (parsed === null) {
    return false;
  }
  return parsed.fromButton || KNOWN_OWNER_COMMANDS.has(parsed.cmd);
};

export const syncDefaultBotCommands = async (
  telegram: TelegramClient,
  logger: Logger
): Promise<void> => {
  try {
    await telegram.setMyCommands({
      commands: DEFAULT_BOT_COMMANDS,
      scope: { type: "default" },
    });
    await telegram.setChatMenuButton({ menuButton: { type: "commands" } });
  } catch (error) {
    logger.warn("Could not sync default Telegram bot commands", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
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

interface CommandView {
  readonly html: string;
  readonly replyMarkup?: InlineKeyboardMarkup | undefined;
}

const isMessageNotModifiedError = (error: unknown): boolean =>
  error instanceof TelegramApiError &&
  error.statusCode === 400 &&
  /message is not modified/iu.test(error.description);

export const buildHelpHtml = (): string =>
  [
    "<b>Pulsegram Menu</b>",
    "Use the buttons below or tap the <b>≡ Menu</b> button anytime.",
  ].join("\n");

const buildStatusView = (ctx: CommandContext): CommandView => {
  const uptime = formatDuration(Date.now() - ctx.startedAtMs);
  const pending = ctx.repos.countPendingPrompts(ctx.chatId);
  const mutedUntil = ctx.repos.getReceiverMutedUntil(ctx.chatId);
  const muteNote =
    mutedUntil !== null && mutedUntil > Date.now()
      ? `\nMuted for ${formatDuration(mutedUntil - Date.now())}`
      : "";

  return {
    html: `<b>Pong!</b>\nUptime: <code>${uptime}</code>\nYour pending prompts: <code>${String(pending)}</code>${muteNote}`,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "↻ Refresh",
            callback_data: encodeCommandCallback({ kind: "status" }),
          },
        ],
      ],
    },
  };
};

const buildPendingView = (ctx: CommandContext): CommandView => {
  const pending = ctx.repos.listPrompts({
    chatId: ctx.chatId,
    status: "pending",
    limit: 20,
  });
  if (pending.length === 0) {
    return {
      html: "No pending prompts.",
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "↻ Refresh",
              callback_data: encodeCommandCallback({ kind: "pending" }),
            },
          ],
        ],
      },
    };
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

  const rows: InlineKeyboardButton[][] = [];
  const cancelTargets = pending.slice(0, MAX_PENDING_CANCEL_BUTTONS);
  for (let i = 0; i < cancelTargets.length; i += 2) {
    const slice = cancelTargets.slice(i, i + 2);
    rows.push(
      slice.map((p) => ({
        text: `✕ ${p.shortId}`,
        callback_data: encodeCommandCallback({
          kind: "cancel",
          shortId: p.shortId,
        }),
      }))
    );
  }

  const footerRow: InlineKeyboardButton[] = [];
  if (pending.length > 1) {
    footerRow.push({
      text: "✕ Cancel All",
      callback_data: encodeCommandCallback({ kind: "cancel_all" }),
    });
  }
  footerRow.push({
    text: "↻ Refresh",
    callback_data: encodeCommandCallback({ kind: "pending" }),
  });
  rows.push(footerRow);

  return {
    html: `<b>Pending Prompts (${String(pending.length)})</b>\n${lines.join("\n")}`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildMuteMenuView = (ctx: CommandContext): CommandView => {
  const mutedUntil = ctx.repos.getReceiverMutedUntil(ctx.chatId);
  const isMuted = mutedUntil !== null && mutedUntil > Date.now();
  const statusLine = isMuted
    ? `Currently muted for <b>${formatDuration(mutedUntil - Date.now())}</b>.\n`
    : "";

  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: "15m",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "15m" }),
      },
      {
        text: "30m",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "30m" }),
      },
      {
        text: "1h",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "1h" }),
      },
    ],
    [
      {
        text: "2h",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "2h" }),
      },
      {
        text: "8h",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "8h" }),
      },
      {
        text: "24h",
        callback_data: encodeCommandCallback({ kind: "mute", duration: "24h" }),
      },
    ],
  ];

  if (isMuted) {
    rows.push([
      {
        text: "🔔 Unmute Now",
        callback_data: encodeCommandCallback({ kind: "unmute" }),
      },
    ]);
  }

  return {
    html: `${statusLine}Choose how long to mute non-critical alerts:`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildHistoryView = (ctx: CommandContext, count: number): CommandView => {
  const recent = ctx.repos.listMessages({ chatId: ctx.chatId, limit: count });
  const selectorRow: InlineKeyboardButton[] = [5, 10, 20].map((n) => ({
    text: n === count ? `• Last ${String(n)} •` : `Last ${String(n)}`,
    callback_data: encodeCommandCallback({ kind: "history", count: n }),
  }));

  if (recent.length === 0) {
    return {
      html: "No message history yet.",
      replyMarkup: { inline_keyboard: [selectorRow] },
    };
  }

  const lines = recent.map((m) => {
    const dir = m.direction === "inbound" ? "<-" : "->";
    const text = (m.text ?? "[media]").replaceAll("\n", " ");
    const preview = text.length > 80 ? `${text.slice(0, 77)}...` : text;
    return `${dir} ${escapeHtml(preview)}`;
  });

  return {
    html: `<b>Recent History (${String(recent.length)})</b>\n${lines.join("\n")}`,
    replyMarkup: { inline_keyboard: [selectorRow] },
  };
};

const buildLeaveConfirmView = (): CommandView => ({
  html: "<b>Leave Pulsegram?</b>\nYou will be unregistered and all of your pending prompts will be cancelled.",
  replyMarkup: {
    inline_keyboard: [
      [
        {
          text: "Confirm Leave",
          callback_data: encodeCommandCallback({ kind: "leave_yes" }),
        },
        {
          text: "Cancel",
          callback_data: encodeCommandCallback({ kind: "leave_cancel" }),
        },
      ],
    ],
  },
});

const sendView = async (
  ctx: CommandContext,
  view: CommandView
): Promise<void> => {
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: view.html,
    isPreformattedHtml: true,
    parseMode: "HTML",
    replyMarkup: view.replyMarkup,
  });
};

const editCallbackView = async (
  ctx: CommandContext,
  callbackQuery: TelegramCallbackQuery,
  view: CommandView
): Promise<void> => {
  if (callbackQuery.message === undefined) {
    await sendView(ctx, view);
    return;
  }
  try {
    await ctx.telegram.editMessageText({
      chatId: callbackQuery.message.chat.id,
      messageId: callbackQuery.message.message_id,
      text: view.html,
      parseMode: "HTML",
      isPreformattedHtml: true,
      replyMarkup: view.replyMarkup ?? { inline_keyboard: [] },
    });
  } catch (error) {
    if (!isMessageNotModifiedError(error)) {
      ctx.logger.debug("Ignored error editing command callback message", {
        chatId: ctx.chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
};

const cancelAllForChat = async (ctx: CommandContext): Promise<number> => {
  const cancelled = ctx.repos.cancelAllPendingPrompts({ chatId: ctx.chatId });
  await Promise.all(
    cancelled.map(async (prompt) => {
      ctx.events.emit("prompt.updated", prompt);
      await ctx.markPromptCancelledOnTelegram(prompt);
    })
  );
  return cancelled.length;
};

const handleCancel = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  const target = rawArgs.trim();
  if (target.length === 0) {
    await sendView(ctx, buildPendingView(ctx));
    return;
  }

  if (target.toLowerCase() === "all") {
    const count = await cancelAllForChat(ctx);
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: `Cancelled <b>${String(count)}</b> pending prompt(s).`,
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

const applyMuteDuration = (
  ctx: CommandContext,
  arg: string
): { readonly ok: boolean; readonly html: string; readonly toast: string } => {
  let durationMs: number;
  try {
    durationMs = parseDuration(arg);
  } catch {
    return {
      ok: false,
      html: `Invalid duration <code>${escapeHtml(arg)}</code>. Try <code>30m</code> or <code>2h</code>.`,
      toast: "Invalid duration",
    };
  }

  if (durationMs <= 0) {
    ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
    return { ok: true, html: "Alerts unmuted.", toast: "Alerts unmuted" };
  }

  const mutedUntil = Date.now() + durationMs;
  ctx.repos.setReceiverMutedUntil(ctx.chatId, mutedUntil);
  const formatted = formatDuration(durationMs);
  return {
    ok: true,
    html: `Muted non-critical alerts for <b>${formatted}</b>. Critical alerts will still be delivered.`,
    toast: `Muted for ${formatted}`,
  };
};

const handleMute = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  const arg = rawArgs.trim();
  if (arg.length === 0) {
    await sendView(ctx, buildMuteMenuView(ctx));
    return;
  }

  const result = applyMuteDuration(ctx, arg);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: result.html,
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
  await sendView(ctx, buildHistoryView(ctx, count));
};

const performReceiverLeave = async (ctx: CommandContext): Promise<void> => {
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
};

const handleLeave = async (ctx: CommandContext): Promise<void> => {
  await performReceiverLeave(ctx);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: "You have been unregistered. Send /start to register again.",
    parseMode: "HTML",
    replyMarkup: { remove_keyboard: true },
  });
};

const answerQuietly = async (
  telegram: TelegramClient,
  callbackQueryId: string,
  text: string
): Promise<void> => {
  await telegram.answerCallbackQuery({ callbackQueryId, text });
};

/**
 * Handles inline sub-menu button callbacks (`pgcmd:*`) for registered receivers.
 */
export const handleCommandCallback = async (
  action: CommandCallbackAction,
  callbackQuery: TelegramCallbackQuery,
  ctx: CommandContext
): Promise<void> => {
  switch (action.kind) {
    case "status": {
      await answerQuietly(ctx.telegram, callbackQuery.id, "Status refreshed");
      await editCallbackView(ctx, callbackQuery, buildStatusView(ctx));
      return;
    }
    case "pending": {
      await answerQuietly(ctx.telegram, callbackQuery.id, "Pending refreshed");
      await editCallbackView(ctx, callbackQuery, buildPendingView(ctx));
      return;
    }
    case "cancel": {
      const cancelled = ctx.repos.cancelPromptIfPending(action.shortId, {
        chatId: ctx.chatId,
      });
      if (cancelled === null) {
        await answerQuietly(
          ctx.telegram,
          callbackQuery.id,
          "Prompt already closed"
        );
      } else {
        ctx.events.emit("prompt.updated", cancelled);
        await ctx.markPromptCancelledOnTelegram(cancelled);
        await answerQuietly(
          ctx.telegram,
          callbackQuery.id,
          `Cancelled ${cancelled.shortId}`
        );
      }
      await editCallbackView(ctx, callbackQuery, buildPendingView(ctx));
      return;
    }
    case "cancel_all": {
      const count = await cancelAllForChat(ctx);
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        `Cancelled ${String(count)} prompt(s)`
      );
      await editCallbackView(ctx, callbackQuery, buildPendingView(ctx));
      return;
    }
    case "mute": {
      const res = applyMuteDuration(ctx, action.duration);
      await answerQuietly(ctx.telegram, callbackQuery.id, res.toast);
      await editCallbackView(ctx, callbackQuery, {
        html: res.html,
        replyMarkup: res.ok
          ? {
              inline_keyboard: [
                [
                  {
                    text: "🔔 Unmute Now",
                    callback_data: encodeCommandCallback({ kind: "unmute" }),
                  },
                ],
              ],
            }
          : buildMuteMenuView(ctx).replyMarkup,
      });
      return;
    }
    case "unmute": {
      ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
      await answerQuietly(ctx.telegram, callbackQuery.id, "Alerts unmuted");
      await editCallbackView(ctx, callbackQuery, {
        html: "Alerts unmuted.",
        replyMarkup: { inline_keyboard: [] },
      });
      return;
    }
    case "history": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        `Showing last ${String(action.count)}`
      );
      await editCallbackView(
        ctx,
        callbackQuery,
        buildHistoryView(ctx, action.count)
      );
      return;
    }
    case "leave_cancel": {
      await answerQuietly(ctx.telegram, callbackQuery.id, "Cancelled");
      await editCallbackView(ctx, callbackQuery, {
        html: "Stayed registered.",
        replyMarkup: { inline_keyboard: [] },
      });
      return;
    }
    case "leave_yes": {
      await performReceiverLeave(ctx);
      await answerQuietly(ctx.telegram, callbackQuery.id, "Unregistered");
      await editCallbackView(ctx, callbackQuery, {
        html: "You have been unregistered.",
        replyMarkup: { inline_keyboard: [] },
      });
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: "Send /start to register again.",
        parseMode: "HTML",
        replyMarkup: { remove_keyboard: true },
      });
      break;
    }
    default: {
      break;
    }
  }
};

/**
 * Handles registered receiver slash commands and persistent menu button taps.
 * Returns true if the message was handled as a command.
 */
export const handleOwnerCommand = async (
  text: string,
  ctx: CommandContext
): Promise<boolean> => {
  const parsed = resolveCommandFromText(text);
  if (parsed === null) {
    return false;
  }
  const { cmd, args } = parsed;

  switch (cmd) {
    case "ping":
    case "status": {
      await sendView(ctx, buildStatusView(ctx));
      return true;
    }
    case "pending": {
      await sendView(ctx, buildPendingView(ctx));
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
    case "leave_prompt": {
      await sendView(ctx, buildLeaveConfirmView());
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
        replyMarkup: buildMainReplyKeyboard(),
      });
      return true;
    }
    case "menu":
    case "help": {
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: buildHelpHtml(),
        isPreformattedHtml: true,
        parseMode: "HTML",
        replyMarkup: buildMainReplyKeyboard(),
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
