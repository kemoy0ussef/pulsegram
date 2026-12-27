import { formatDuration, parseDuration } from "../core/duration.js";
import { escapeHtml, TELEGRAM_MAX_MESSAGE_LENGTH } from "../core/format.js";
import type { Logger } from "../core/logger.js";
import type { PromptRecord, ReceiverRecord } from "../core/types.js";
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
const MAX_SUBSCRIBER_REMOVE_BUTTONS = 10;

const MENU_BUTTON_LABELS = {
  status: "📊 Status",
  pending: "📋 Pending",
  mute: "🔕 Mute",
  unmute: "🔔 Unmute",
  history: "🕘 History",
  leave: "🚪 Leave",
  subscribers: "👥 Subscribers",
  password: "🔑 Password",
} as const;

const MENU_BUTTON_TO_CMD = new Map<string, string>([
  [MENU_BUTTON_LABELS.status, "status"],
  [MENU_BUTTON_LABELS.pending, "pending"],
  [MENU_BUTTON_LABELS.mute, "mute"],
  [MENU_BUTTON_LABELS.unmute, "unmute"],
  [MENU_BUTTON_LABELS.history, "history"],
  [MENU_BUTTON_LABELS.leave, "leave_prompt"],
  [MENU_BUTTON_LABELS.subscribers, "subscribers"],
  [MENU_BUTTON_LABELS.password, "password"],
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
  "subscribers",
  "receivers",
  "remove",
  "password",
  "setpassword",
]);

export const DEFAULT_BOT_COMMANDS: readonly TelegramBotCommand[] = [
  { command: "start", description: "Open menu or register" },
];

export const buildMainReplyKeyboard = (
  isAdmin = false
): ReplyKeyboardMarkup => {
  const keyboard: { readonly text: string }[][] = [
    [{ text: MENU_BUTTON_LABELS.status }, { text: MENU_BUTTON_LABELS.pending }],
    [{ text: MENU_BUTTON_LABELS.mute }, { text: MENU_BUTTON_LABELS.unmute }],
    [{ text: MENU_BUTTON_LABELS.history }, { text: MENU_BUTTON_LABELS.leave }],
  ];
  if (isAdmin) {
    keyboard.push([
      { text: MENU_BUTTON_LABELS.subscribers },
      { text: MENU_BUTTON_LABELS.password },
    ]);
  }
  return {
    keyboard,
    is_persistent: true,
    resize_keyboard: true,
    input_field_placeholder: "Choose a command or reply...",
  };
};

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
  readonly isAdmin: boolean;
  readonly messageId?: number | undefined;
  readonly startedAtMs: number;
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly events: HubEventBus;
  readonly logger: Logger;
  readonly markPromptCancelledOnTelegram: (
    prompt: PromptRecord
  ) => Promise<void>;
  readonly startAwaitingNewPassword: (
    chatId: number,
    promptMessageId?: number
  ) => void;
  readonly clearAwaitingNewPassword: (
    chatId: number,
    options?: {
      readonly updatedHtml?: string | undefined;
      readonly skipEdit?: boolean | undefined;
    }
  ) => Promise<boolean>;
  readonly consumeMatchingPasswordPrompt: (
    chatId: number,
    callbackMessageId?: number
  ) => Promise<boolean>;
  readonly stripStaleButtons: (
    chatId: number,
    messageId: number
  ) => Promise<void>;
  readonly updateRegistrationPassword: (newPassword: string) => void;
  readonly tryDeletePasswordMessage: (
    chatId: number,
    messageId: number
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

const formatSubscriberLabel = (r: ReceiverRecord): string => {
  const cleanUsername =
    r.username === null ? "" : r.username.trim().replace(/^@+/u, "");
  if (cleanUsername.length > 0) {
    return `@${cleanUsername}`;
  }
  const fullName = [r.firstName, r.lastName].filter(Boolean).join(" ").trim();
  if (fullName.length > 0) {
    return fullName;
  }
  return String(r.userId);
};

const formatSubscriberLine = (
  r: ReceiverRecord,
  adminChatId: number,
  nowMs: number
): string => {
  const cleanUsername =
    r.username === null ? "" : r.username.trim().replace(/^@+/u, "");
  const handle =
    cleanUsername.length > 0
      ? `@${escapeHtml(cleanUsername)}`
      : "(no @username)";
  const name = [r.firstName, r.lastName].filter(Boolean).join(" ").trim();
  const nameTag = name.length > 0 ? ` (${escapeHtml(name)})` : "";
  const adminTag = r.userId === adminChatId ? " <b>[admin]</b>" : "";
  const muteTag =
    r.mutedUntil !== null && r.mutedUntil > nowMs ? " <i>[muted]</i>" : "";
  return `• <code>${String(r.userId)}</code> ${handle}${nameTag}${adminTag}${muteTag}`;
};

const buildSubscribersView = (ctx: CommandContext): CommandView => {
  const receivers = ctx.repos.listReceivers();
  if (receivers.length === 0) {
    return {
      html: "No registered subscribers.",
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "↻ Refresh",
              callback_data: encodeCommandCallback({ kind: "subs" }),
            },
          ],
        ],
      },
    };
  }

  const nowMs = Date.now();
  const lines = receivers.map((r) =>
    formatSubscriberLine(r, ctx.chatId, nowMs)
  );
  const allRemovable = receivers.filter((r) => r.userId !== ctx.chatId);
  const removable = allRemovable.slice(0, MAX_SUBSCRIBER_REMOVE_BUTTONS);

  const rows: InlineKeyboardButton[][] = [];
  for (let i = 0; i < removable.length; i += 2) {
    const slice = removable.slice(i, i + 2);
    rows.push(
      slice.map((r) => {
        const label = formatSubscriberLabel(r);
        const shortLabel =
          label.length > 20 ? `${label.slice(0, 17)}...` : label;
        return {
          text: `🗑 ${shortLabel}`,
          callback_data: encodeCommandCallback({
            kind: "rmsub",
            userId: r.userId,
          }),
        };
      })
    );
  }

  rows.push([
    {
      text: "↻ Refresh",
      callback_data: encodeCommandCallback({ kind: "subs" }),
    },
  ]);

  const header = `<b>Subscribers (${String(receivers.length)})</b>`;
  const hintLine =
    allRemovable.length > MAX_SUBSCRIBER_REMOVE_BUTTONS
      ? "\n\n<i>Use /remove &lt;id|@username&gt; to remove subscribers not listed on buttons.</i>"
      : "";
  const maxLinesBudget = Math.max(
    64,
    TELEGRAM_MAX_MESSAGE_LENGTH - header.length - hintLine.length - 48
  );
  const includedLines: string[] = [];
  let usedLength = 0;
  for (const line of lines) {
    const addition = (includedLines.length > 0 ? 1 : 0) + line.length;
    if (usedLength + addition > maxLinesBudget && includedLines.length > 0) {
      break;
    }
    includedLines.push(line);
    usedLength += addition;
  }
  const omittedCount = lines.length - includedLines.length;
  if (omittedCount > 0) {
    includedLines.push(`… and ${String(omittedCount)} more`);
  }

  return {
    html: `${header}\n${includedLines.join("\n")}${hintLine}`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildRemoveSubscriberConfirmView = (
  receiver: ReceiverRecord
): CommandView => {
  const cleanUsername =
    receiver.username === null
      ? ""
      : receiver.username.trim().replace(/^@+/u, "");
  const handle =
    cleanUsername.length > 0
      ? `@${escapeHtml(cleanUsername)}`
      : "(no @username)";
  const name = [receiver.firstName, receiver.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();
  const nameTag = name.length > 0 ? ` (${escapeHtml(name)})` : "";

  return {
    html: [
      "<b>Remove subscriber?</b>",
      `<code>${String(receiver.userId)}</code> ${handle}${nameTag}`,
      "They will be unregistered (not banned) and can re-register anytime with /start.",
    ].join("\n"),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "Confirm Remove",
            callback_data: encodeCommandCallback({
              kind: "rmsub_yes",
              userId: receiver.userId,
            }),
          },
          {
            text: "Cancel",
            callback_data: encodeCommandCallback({ kind: "subs" }),
          },
        ],
      ],
    },
  };
};

const buildPasswordPromptView = (): CommandView => ({
  html: "<b>Change Registration Password</b>\nSend the new registration password as your next message (it will be deleted automatically).",
  replyMarkup: {
    inline_keyboard: [
      [
        {
          text: "Cancel",
          callback_data: encodeCommandCallback({ kind: "pwd_cancel" }),
        },
      ],
    ],
  },
});

const sendView = async (
  ctx: CommandContext,
  view: CommandView
): Promise<number | undefined> => {
  const sent = await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: view.html,
    isPreformattedHtml: true,
    parseMode: "HTML",
    replyMarkup: view.replyMarkup,
  });
  return sent.at(-1)?.message_id;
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
  await ctx.clearAwaitingNewPassword(ctx.chatId, {
    updatedHtml: "Password change cancelled.",
  });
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

const removeSubscriberByAdmin = async (
  ctx: CommandContext,
  targetUserId: number
): Promise<boolean> => {
  await ctx.clearAwaitingNewPassword(targetUserId, {
    updatedHtml: "Password change cancelled.",
  });
  const result = ctx.repos.removeReceiver(targetUserId);
  ctx.repos.clearRegistrationAttempt(targetUserId);
  await Promise.all(
    result.cancelledPrompts.map(async (prompt) => {
      ctx.events.emit("prompt.updated", prompt);
      await ctx.markPromptCancelledOnTelegram(prompt);
    })
  );
  if (result.removed) {
    ctx.events.emit("receiver.removed", { userId: targetUserId });
    if (targetUserId !== ctx.chatId) {
      try {
        await ctx.telegram.sendMessage({
          chatId: targetUserId,
          text: "You have been removed from Pulsegram by an admin. Send /start to register again.",
          parseMode: "HTML",
          replyMarkup: { remove_keyboard: true },
        });
      } catch (error) {
        ctx.logger.debug("Could not notify removed subscriber on Telegram", {
          targetUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return result.removed;
};

const sendAdminOnlyMessage = async (ctx: CommandContext): Promise<void> => {
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: "This command is restricted to the bot admin.",
    parseMode: "HTML",
  });
};

const handleRemoveSubscriberCommand = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  if (!ctx.isAdmin) {
    await sendAdminOnlyMessage(ctx);
    return;
  }
  const target = rawArgs.trim();
  if (target.length === 0) {
    await sendView(ctx, buildSubscribersView(ctx));
    return;
  }
  const receiver = ctx.repos.resolveReceiver(target);
  if (receiver === null) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: `No registered subscriber found matching <code>${escapeHtml(target)}</code>.`,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }
  await removeSubscriberByAdmin(ctx, receiver.userId);
  const label = formatSubscriberLabel(receiver);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: `Removed subscriber <code>${String(receiver.userId)}</code> (${escapeHtml(label)}). They can re-register anytime with /start.`,
    isPreformattedHtml: true,
    parseMode: "HTML",
    replyMarkup:
      receiver.userId === ctx.chatId ? { remove_keyboard: true } : undefined,
  });
};

const handlePasswordCommand = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  if (!ctx.isAdmin) {
    await sendAdminOnlyMessage(ctx);
    return;
  }
  const newPassword = rawArgs.trim();
  if (newPassword.length > 0) {
    if (ctx.messageId !== undefined) {
      await ctx.tryDeletePasswordMessage(ctx.chatId, ctx.messageId);
    }
    ctx.updateRegistrationPassword(newPassword);
    await ctx.clearAwaitingNewPassword(ctx.chatId, {
      updatedHtml: "<b>Change Registration Password</b>\nPassword updated.",
    });
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: "Registration password updated. New subscribers will need the new password to register.",
      parseMode: "HTML",
    });
    return;
  }
  await ctx.clearAwaitingNewPassword(ctx.chatId, {
    updatedHtml: "Password change cancelled.",
  });
  const promptMessageId = await sendView(ctx, buildPasswordPromptView());
  ctx.startAwaitingNewPassword(ctx.chatId, promptMessageId);
};

const answerQuietly = async (
  telegram: TelegramClient,
  callbackQueryId: string,
  text: string
): Promise<void> => {
  await telegram.answerCallbackQuery({ callbackQueryId, text });
};

const handleAdminCallback = async (
  action: Extract<
    CommandCallbackAction,
    { readonly kind: "subs" | "rmsub" | "rmsub_yes" | "pwd_cancel" }
  >,
  callbackQuery: TelegramCallbackQuery,
  ctx: CommandContext
): Promise<void> => {
  if (!ctx.isAdmin) {
    await answerQuietly(ctx.telegram, callbackQuery.id, "Admin only.");
    return;
  }

  switch (action.kind) {
    case "subs": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        "Subscribers refreshed"
      );
      await editCallbackView(ctx, callbackQuery, buildSubscribersView(ctx));
      return;
    }
    case "rmsub": {
      const target = ctx.repos.getReceiverById(action.userId);
      if (target === null) {
        await answerQuietly(
          ctx.telegram,
          callbackQuery.id,
          "Subscriber not found"
        );
        await editCallbackView(ctx, callbackQuery, buildSubscribersView(ctx));
        return;
      }
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        `Confirm removing ${formatSubscriberLabel(target)}`
      );
      await editCallbackView(
        ctx,
        callbackQuery,
        buildRemoveSubscriberConfirmView(target)
      );
      return;
    }
    case "rmsub_yes": {
      const target = ctx.repos.getReceiverById(action.userId);
      const removed = await removeSubscriberByAdmin(ctx, action.userId);
      const label =
        target === null ? String(action.userId) : formatSubscriberLabel(target);
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        removed ? `Removed ${label}` : "Subscriber already removed"
      );
      await editCallbackView(ctx, callbackQuery, buildSubscribersView(ctx));
      return;
    }
    case "pwd_cancel": {
      const matched = await ctx.consumeMatchingPasswordPrompt(
        ctx.chatId,
        callbackQuery.message?.message_id
      );
      if (!matched) {
        await answerQuietly(
          ctx.telegram,
          callbackQuery.id,
          "This prompt is already closed."
        );
        if (callbackQuery.message !== undefined) {
          await ctx.stripStaleButtons(
            callbackQuery.message.chat.id,
            callbackQuery.message.message_id
          );
        }
        return;
      }
      await answerQuietly(ctx.telegram, callbackQuery.id, "Cancelled");
      await editCallbackView(ctx, callbackQuery, {
        html: "Password change cancelled.",
        replyMarkup: { inline_keyboard: [] },
      });
      break;
    }
    default: {
      break;
    }
  }
};

/**
 * Handles inline sub-menu button callbacks (`pgcmd:*`) for registered receivers.
 */
export const handleCommandCallback = async (
  action: CommandCallbackAction,
  callbackQuery: TelegramCallbackQuery,
  ctx: CommandContext
): Promise<void> => {
  if (
    action.kind === "subs" ||
    action.kind === "rmsub" ||
    action.kind === "rmsub_yes" ||
    action.kind === "pwd_cancel"
  ) {
    await handleAdminCallback(action, callbackQuery, ctx);
    return;
  }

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
    case "subscribers":
    case "receivers": {
      if (!ctx.isAdmin) {
        await sendAdminOnlyMessage(ctx);
        return true;
      }
      await sendView(ctx, buildSubscribersView(ctx));
      return true;
    }
    case "remove": {
      await handleRemoveSubscriberCommand(ctx, args);
      return true;
    }
    case "password":
    case "setpassword": {
      await handlePasswordCommand(ctx, args);
      return true;
    }
    case "start": {
      await ctx.telegram.sendMessage({
        chatId: ctx.chatId,
        text: `You are already registered!\n\n${buildHelpHtml()}`,
        isPreformattedHtml: true,
        parseMode: "HTML",
        replyMarkup: buildMainReplyKeyboard(ctx.isAdmin),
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
        replyMarkup: buildMainReplyKeyboard(ctx.isAdmin),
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
