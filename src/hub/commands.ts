import { resolveBotCopy } from "../bot/copy.js";
import type { ResolvedBotCopy } from "../bot/copy.js";
import { resolveMenuButtonMatch } from "../bot/keyboard.js";
import type { BotExtension } from "../bot/types.js";
import { parseDuration } from "../core/duration.js";
import {
  escapeHtml,
  sliceSafeUtf16,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../core/format.js";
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
import {
  formatArabicDuration,
  INPUT_FIELD_PLACEHOLDER,
  MENU_BUTTON_LABELS,
  START_COMMAND_DESCRIPTION,
  TG_MESSAGES,
} from "./messages.js";

export { MENU_BUTTON_LABELS } from "./messages.js";

const COMMAND_PATTERN =
  /^\/(?<cmd>[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+(?<args>.*))?$/su;

const MAX_PENDING_CANCEL_BUTTONS = 10;
const MAX_SUBSCRIBER_REMOVE_BUTTONS = 10;
const MAX_TELEGRAM_BOT_COMMANDS = 100;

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
  { command: "start", description: START_COMMAND_DESCRIPTION },
];

export const buildMainReplyKeyboard = (
  isAdmin = false
): ReplyKeyboardMarkup => {
  const keyboard: { readonly text: string }[][] = isAdmin
    ? [
        [
          { text: MENU_BUTTON_LABELS.mute },
          { text: MENU_BUTTON_LABELS.unmute },
        ],
        [
          { text: MENU_BUTTON_LABELS.status },
          { text: MENU_BUTTON_LABELS.subscribers },
        ],
        [
          { text: MENU_BUTTON_LABELS.password },
          { text: MENU_BUTTON_LABELS.leave },
        ],
      ]
    : [
        [
          { text: MENU_BUTTON_LABELS.mute },
          { text: MENU_BUTTON_LABELS.unmute },
        ],
        [{ text: MENU_BUTTON_LABELS.leave }],
      ];
  return {
    keyboard,
    is_persistent: true,
    resize_keyboard: true,
    input_field_placeholder: INPUT_FIELD_PLACEHOLDER,
  };
};

export interface ParsedOwnerCommand {
  readonly cmd: string;
  readonly args: string;
  readonly fromButton: boolean;
}

export const resolveCommandFromText = (
  text: string,
  extension?: BotExtension
): ParsedOwnerCommand | null => {
  const trimmed = text.trim();
  const menuMatch = resolveMenuButtonMatch(trimmed, extension);
  if (menuMatch !== null) {
    if (menuMatch.kind === "builtin") {
      return { cmd: menuMatch.cmd, args: "", fromButton: true };
    }
    return null;
  }
  const match = COMMAND_PATTERN.exec(trimmed);
  const cmd = match?.groups?.cmd?.toLowerCase();
  if (cmd === undefined) {
    return null;
  }
  return { cmd, args: match?.groups?.args ?? "", fromButton: false };
};

export const isKnownOwnerCommand = (
  text: string,
  extension?: BotExtension
): boolean => {
  const parsed = resolveCommandFromText(text, extension);
  if (parsed === null) {
    return false;
  }
  return parsed.fromButton || KNOWN_OWNER_COMMANDS.has(parsed.cmd);
};

const resolveStartCommandDescription = (extension?: BotExtension): string => {
  const customStart = extension?.commands?.find(
    (cmd) =>
      cmd.showInMenu === true && cmd.name.trim().toLowerCase() === "start"
  );
  const customDesc = customStart?.description?.trim();
  if (customDesc !== undefined && customDesc.length > 0) {
    return customDesc;
  }
  return extension?.copy?.startCommandDescription ?? START_COMMAND_DESCRIPTION;
};

const buildSyncedBotCommands = (
  extension?: BotExtension
): TelegramBotCommand[] => {
  const commands: TelegramBotCommand[] = [
    {
      command: "start",
      description: resolveStartCommandDescription(extension),
    },
  ];
  const seen = new Set<string>(["start"]);

  for (const cmd of extension?.commands ?? []) {
    if (commands.length >= MAX_TELEGRAM_BOT_COMMANDS) {
      break;
    }
    if (cmd.showInMenu !== true) {
      continue;
    }
    const name = cmd.name.trim().toLowerCase();
    const description = cmd.description?.trim() ?? "";
    if (name.length > 0 && description.length > 0 && !seen.has(name)) {
      seen.add(name);
      commands.push({ command: name, description });
    }
  }
  return commands;
};

export const syncDefaultBotCommands = async (
  telegram: TelegramClient,
  logger: Logger,
  extension?: BotExtension
): Promise<void> => {
  const commands = buildSyncedBotCommands(extension);

  try {
    await telegram.setMyCommands({
      commands,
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
  readonly extension?: BotExtension | undefined;
  readonly copy?: ResolvedBotCopy | undefined;
  readonly buildReplyKeyboard?:
    | (() => Promise<ReplyKeyboardMarkup | undefined>)
    | undefined;
  readonly onCancelChatTasks?: ((chatId: number) => void) | undefined;
  readonly onAlreadyRegistered?: (() => Promise<void>) | undefined;
  readonly onHelp?:
    | ((cmd: string, args: string, fromButton: boolean) => Promise<void>)
    | undefined;
  readonly onUnknownCommand?:
    | ((cmd: string, args: string) => Promise<void>)
    | undefined;
  readonly onLeaveStage?:
    | ((
        sendDefault: () => Promise<void>,
        removedReceiver?: ReceiverRecord | null
      ) => Promise<void>)
    | undefined;
  readonly onRemovedByAdminStage?:
    | ((
        targetUserId: number,
        sendDefault: () => Promise<void>,
        removedReceiver?: ReceiverRecord | null
      ) => Promise<void>)
    | undefined;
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

const getCopy = (ctx: CommandContext): ResolvedBotCopy =>
  ctx.copy ?? resolveBotCopy(ctx.extension);

const isMessageNotModifiedError = (error: unknown): boolean =>
  error instanceof TelegramApiError &&
  error.statusCode === 400 &&
  /message is not modified/iu.test(error.description);

export const buildHelpHtml = (): string => TG_MESSAGES.helpHtml;

const buildStatusView = (ctx: CommandContext): CommandView => {
  const uptime = formatArabicDuration(Date.now() - ctx.startedAtMs);
  const pending = ctx.repos.countPendingPrompts(ctx.chatId);
  const mutedUntil = ctx.repos.getReceiverMutedUntil(ctx.chatId);
  const mutedFor =
    mutedUntil !== null && mutedUntil > Date.now()
      ? formatArabicDuration(mutedUntil - Date.now())
      : undefined;

  const copy = getCopy(ctx);
  return {
    html: copy.messages.statusHtml({
      uptime,
      pendingCount: pending,
      mutedFor,
    }),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: copy.buttons.refresh,
            callback_data: encodeCommandCallback({ kind: "status" }),
          },
        ],
      ],
    },
  };
};

const buildPendingView = (ctx: CommandContext): CommandView => {
  const copy = getCopy(ctx);
  const pending = ctx.repos.listPrompts({
    chatId: ctx.chatId,
    status: "pending",
    limit: 20,
  });
  if (pending.length === 0) {
    return {
      html: copy.messages.pendingEmptyHtml,
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: copy.buttons.refresh,
              callback_data: encodeCommandCallback({ kind: "pending" }),
            },
          ],
        ],
      },
    };
  }

  const nowMs = Date.now();
  const lines = pending.map((p) => {
    const preview =
      p.text.length > 60 ? `${sliceSafeUtf16(p.text, 57)}...` : p.text;
    const src = p.source === null ? "" : ` [${escapeHtml(p.source)}]`;
    const exp =
      p.expiresAt === null
        ? copy.messages.pendingNoExpiry
        : copy.messages.pendingExpiresIn(
            formatArabicDuration(Math.max(0, p.expiresAt - nowMs))
          );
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
      text: copy.buttons.cancelAll,
      callback_data: encodeCommandCallback({ kind: "cancel_all" }),
    });
  }
  footerRow.push({
    text: copy.buttons.refresh,
    callback_data: encodeCommandCallback({ kind: "pending" }),
  });
  rows.push(footerRow);

  return {
    html: `${copy.messages.pendingHeaderHtml(pending.length)}\n${lines.join("\n")}`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildMuteMenuView = (ctx: CommandContext): CommandView => {
  const copy = getCopy(ctx);
  const mutedUntil = ctx.repos.getReceiverMutedUntil(ctx.chatId);
  const isMuted = mutedUntil !== null && mutedUntil > Date.now();
  const statusLine = isMuted
    ? copy.messages.muteCurrentlyMutedLine(
        formatArabicDuration(mutedUntil - Date.now())
      )
    : "";

  const rows: InlineKeyboardButton[][] = [
    [
      {
        text: copy.buttons.muteDurations["15m"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "15m" }),
      },
      {
        text: copy.buttons.muteDurations["30m"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "30m" }),
      },
      {
        text: copy.buttons.muteDurations["1h"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "1h" }),
      },
    ],
    [
      {
        text: copy.buttons.muteDurations["2h"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "2h" }),
      },
      {
        text: copy.buttons.muteDurations["8h"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "8h" }),
      },
      {
        text: copy.buttons.muteDurations["24h"],
        callback_data: encodeCommandCallback({ kind: "mute", duration: "24h" }),
      },
    ],
  ];

  if (isMuted) {
    rows.push([
      {
        text: copy.buttons.unmuteNow,
        callback_data: encodeCommandCallback({ kind: "unmute" }),
      },
    ]);
  }

  return {
    html: `${statusLine}${copy.messages.mutePromptLine}`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildHistoryView = (ctx: CommandContext, count: number): CommandView => {
  const copy = getCopy(ctx);
  const recent = ctx.repos.listMessages({ chatId: ctx.chatId, limit: count });
  const selectorRow: InlineKeyboardButton[] = [5, 10, 20].map((n) => ({
    text: copy.buttons.historyCount(n, n === count),
    callback_data: encodeCommandCallback({ kind: "history", count: n }),
  }));

  if (recent.length === 0) {
    return {
      html: copy.messages.historyEmptyHtml,
      replyMarkup: { inline_keyboard: [selectorRow] },
    };
  }

  const lines = recent.map((m) => {
    const dir = m.direction === "inbound" ? "<-" : "->";
    const text = (m.text ?? copy.messages.historyMediaPlaceholder).replaceAll(
      "\n",
      " "
    );
    const preview = text.length > 80 ? `${sliceSafeUtf16(text, 77)}...` : text;
    return `${dir} ${escapeHtml(preview)}`;
  });

  return {
    html: `${copy.messages.historyHeaderHtml(recent.length)}\n${lines.join("\n")}`,
    replyMarkup: { inline_keyboard: [selectorRow] },
  };
};

const buildLeaveConfirmView = (ctx: CommandContext): CommandView => {
  const copy = getCopy(ctx);
  return {
    html: copy.messages.leaveConfirmHtml,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: copy.buttons.confirmLeave,
            callback_data: encodeCommandCallback({ kind: "leave_yes" }),
          },
          {
            text: copy.buttons.cancel,
            callback_data: encodeCommandCallback({ kind: "leave_cancel" }),
          },
        ],
      ],
    },
  };
};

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
  nowMs: number,
  copy: ResolvedBotCopy
): string => {
  const cleanUsername =
    r.username === null ? "" : r.username.trim().replace(/^@+/u, "");
  const handle =
    cleanUsername.length > 0
      ? `@${escapeHtml(cleanUsername)}`
      : copy.messages.subscriberNoUsername;
  const name = [r.firstName, r.lastName].filter(Boolean).join(" ").trim();
  const nameTag = name.length > 0 ? ` (${escapeHtml(name)})` : "";
  const adminTag =
    r.userId === adminChatId ? copy.messages.subscriberAdminTag : "";
  const muteTag =
    r.mutedUntil !== null && r.mutedUntil > nowMs
      ? copy.messages.subscriberMutedTag
      : "";
  return `• <code>${String(r.userId)}</code> ${handle}${nameTag}${adminTag}${muteTag}`;
};

const buildSubscribersView = (ctx: CommandContext): CommandView => {
  const copy = getCopy(ctx);
  const receivers = ctx.repos.listReceivers();
  if (receivers.length === 0) {
    return {
      html: copy.messages.subscribersEmptyHtml,
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: copy.buttons.refresh,
              callback_data: encodeCommandCallback({ kind: "subs" }),
            },
          ],
        ],
      },
    };
  }

  const nowMs = Date.now();
  const lines = receivers.map((r) =>
    formatSubscriberLine(r, ctx.chatId, nowMs, copy)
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
          label.length > 20 ? `${sliceSafeUtf16(label, 17)}...` : label;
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
      text: copy.buttons.refresh,
      callback_data: encodeCommandCallback({ kind: "subs" }),
    },
  ]);

  const header = copy.messages.subscribersHeaderHtml(receivers.length);
  const hintLine =
    allRemovable.length > MAX_SUBSCRIBER_REMOVE_BUTTONS
      ? copy.messages.subscribersOverflowHintHtml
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
    includedLines.push(copy.messages.subscribersOmittedLine(omittedCount));
  }

  return {
    html: `${header}\n${includedLines.join("\n")}${hintLine}`,
    replyMarkup: { inline_keyboard: rows },
  };
};

const buildRemoveSubscriberConfirmView = (
  ctx: CommandContext,
  receiver: ReceiverRecord
): CommandView => {
  const copy = getCopy(ctx);
  const cleanUsername =
    receiver.username === null
      ? ""
      : receiver.username.trim().replace(/^@+/u, "");
  const handle =
    cleanUsername.length > 0
      ? `@${escapeHtml(cleanUsername)}`
      : copy.messages.subscriberNoUsername;
  const name = [receiver.firstName, receiver.lastName]
    .filter(Boolean)
    .join(" ")
    .trim();
  const nameTag = name.length > 0 ? ` (${escapeHtml(name)})` : "";

  return {
    html: copy.messages.removeSubscriberConfirmHtml({
      userId: receiver.userId,
      handle,
      nameTag,
    }),
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: copy.buttons.confirmRemove,
            callback_data: encodeCommandCallback({
              kind: "rmsub_yes",
              userId: receiver.userId,
            }),
          },
          {
            text: copy.buttons.cancel,
            callback_data: encodeCommandCallback({ kind: "subs" }),
          },
        ],
      ],
    },
  };
};

const buildPasswordPromptView = (ctx: CommandContext): CommandView => {
  const copy = getCopy(ctx);
  return {
    html: copy.messages.passwordPromptHtml,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: copy.buttons.cancel,
            callback_data: encodeCommandCallback({ kind: "pwd_cancel" }),
          },
        ],
      ],
    },
  };
};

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
  const copy = getCopy(ctx);
  const target = rawArgs.trim();
  if (target.length === 0) {
    await sendView(ctx, buildPendingView(ctx));
    return;
  }

  if (target.toLowerCase() === "all") {
    const count = await cancelAllForChat(ctx);
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: copy.messages.cancelAllHtml(count),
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
      text: copy.messages.cancelNotFoundHtml(escapeHtml(target)),
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }

  ctx.events.emit("prompt.updated", cancelled);
  await ctx.markPromptCancelledOnTelegram(cancelled);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: copy.messages.cancelSingleHtml(escapeHtml(cancelled.shortId)),
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const applyMuteDuration = (
  ctx: CommandContext,
  arg: string
): { readonly ok: boolean; readonly html: string; readonly toast: string } => {
  const copy = getCopy(ctx);
  let durationMs: number;
  try {
    durationMs = parseDuration(arg);
  } catch {
    return {
      ok: false,
      html: copy.messages.invalidDurationHtml(escapeHtml(arg)),
      toast: copy.toasts.invalidDuration,
    };
  }

  if (durationMs <= 0) {
    ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
    return {
      ok: true,
      html: copy.messages.unmutedHtml,
      toast: copy.toasts.unmuted,
    };
  }

  const mutedUntil = Date.now() + durationMs;
  ctx.repos.setReceiverMutedUntil(ctx.chatId, mutedUntil);
  const formatted = formatArabicDuration(durationMs);
  return {
    ok: true,
    html: copy.messages.mutedConfirmationHtml(formatted),
    toast: copy.toasts.mutedFor(formatted),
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
  const copy = getCopy(ctx);
  ctx.repos.setReceiverMutedUntil(ctx.chatId, null);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: copy.messages.unmutedHtml,
    isPreformattedHtml: true,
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

const performReceiverLeave = async (
  ctx: CommandContext
): Promise<ReceiverRecord | null> => {
  const copy = getCopy(ctx);
  const departingReceiver = ctx.repos.getReceiverById(ctx.chatId);
  ctx.onCancelChatTasks?.(ctx.chatId);
  await ctx.clearAwaitingNewPassword(ctx.chatId, {
    updatedHtml: copy.messages.passwordCancelledHtml,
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
  return departingReceiver;
};

const handleLeave = async (ctx: CommandContext): Promise<void> => {
  const copy = getCopy(ctx);
  const departingReceiver = await performReceiverLeave(ctx);
  const sendDefault = async (): Promise<void> => {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: copy.messages.leaveDoneCommandHtml,
      isPreformattedHtml: true,
      parseMode: "HTML",
      replyMarkup: { remove_keyboard: true },
    });
  };
  if (ctx.onLeaveStage !== undefined) {
    await ctx.onLeaveStage(sendDefault, departingReceiver);
    return;
  }
  await sendDefault();
};

const removeSubscriberByAdmin = async (
  ctx: CommandContext,
  targetUserId: number
): Promise<boolean> => {
  const copy = getCopy(ctx);
  const targetReceiver = ctx.repos.getReceiverById(targetUserId);
  ctx.onCancelChatTasks?.(targetUserId);
  await ctx.clearAwaitingNewPassword(targetUserId, {
    updatedHtml: copy.messages.passwordCancelledHtml,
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
      const sendDefault = async (): Promise<void> => {
        try {
          await ctx.telegram.sendMessage({
            chatId: targetUserId,
            text: copy.messages.removedByAdminNoticeHtml,
            isPreformattedHtml: true,
            parseMode: "HTML",
            replyMarkup: { remove_keyboard: true },
          });
        } catch (error) {
          ctx.logger.debug("Could not notify removed subscriber on Telegram", {
            targetUserId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };
      await (ctx.onRemovedByAdminStage === undefined
        ? sendDefault()
        : ctx.onRemovedByAdminStage(targetUserId, sendDefault, targetReceiver));
    }
  }
  return result.removed;
};

const sendAdminOnlyMessage = async (ctx: CommandContext): Promise<void> => {
  const copy = getCopy(ctx);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: copy.messages.adminOnlyHtml,
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

const handleStatusCommand = async (ctx: CommandContext): Promise<void> => {
  if (!ctx.isAdmin) {
    await sendAdminOnlyMessage(ctx);
    return;
  }
  await sendView(ctx, buildStatusView(ctx));
};

const handleSubscribersCommand = async (ctx: CommandContext): Promise<void> => {
  if (!ctx.isAdmin) {
    await sendAdminOnlyMessage(ctx);
    return;
  }
  await sendView(ctx, buildSubscribersView(ctx));
};

const handleRemoveSubscriberCommand = async (
  ctx: CommandContext,
  rawArgs: string
): Promise<void> => {
  if (!ctx.isAdmin) {
    await sendAdminOnlyMessage(ctx);
    return;
  }
  const copy = getCopy(ctx);
  const target = rawArgs.trim();
  if (target.length === 0) {
    await sendView(ctx, buildSubscribersView(ctx));
    return;
  }
  const receiver = ctx.repos.resolveReceiver(target);
  if (receiver === null) {
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: copy.messages.subscriberNotFoundHtml(escapeHtml(target)),
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }
  await removeSubscriberByAdmin(ctx, receiver.userId);
  const label = formatSubscriberLabel(receiver);
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: copy.messages.removedSubscriberConfirmHtml(
      receiver.userId,
      escapeHtml(label)
    ),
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
  const copy = getCopy(ctx);
  const newPassword = rawArgs.trim();
  if (newPassword.length > 0) {
    if (ctx.messageId !== undefined) {
      await ctx.tryDeletePasswordMessage(ctx.chatId, ctx.messageId);
    }
    ctx.updateRegistrationPassword(newPassword);
    await ctx.clearAwaitingNewPassword(ctx.chatId, {
      updatedHtml: copy.messages.passwordUpdatedEditHtml,
    });
    await ctx.telegram.sendMessage({
      chatId: ctx.chatId,
      text: copy.messages.passwordUpdatedMessageHtml,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return;
  }
  await ctx.clearAwaitingNewPassword(ctx.chatId, {
    updatedHtml: copy.messages.passwordCancelledHtml,
  });
  const promptMessageId = await sendView(ctx, buildPasswordPromptView(ctx));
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
    { readonly kind: "status" | "subs" | "rmsub" | "rmsub_yes" | "pwd_cancel" }
  >,
  callbackQuery: TelegramCallbackQuery,
  ctx: CommandContext
): Promise<void> => {
  const copy = getCopy(ctx);
  if (!ctx.isAdmin) {
    await answerQuietly(ctx.telegram, callbackQuery.id, copy.toasts.adminOnly);
    return;
  }

  switch (action.kind) {
    case "status": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.statusRefreshed
      );
      await editCallbackView(ctx, callbackQuery, buildStatusView(ctx));
      return;
    }
    case "subs": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.subscribersRefreshed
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
          copy.toasts.subscriberNotFound
        );
        await editCallbackView(ctx, callbackQuery, buildSubscribersView(ctx));
        return;
      }
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.confirmRemoveSubscriber(formatSubscriberLabel(target))
      );
      await editCallbackView(
        ctx,
        callbackQuery,
        buildRemoveSubscriberConfirmView(ctx, target)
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
        removed
          ? copy.toasts.removedSubscriber(label)
          : copy.toasts.subscriberAlreadyRemoved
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
          copy.toasts.promptAlreadyClosed
        );
        if (callbackQuery.message !== undefined) {
          await ctx.stripStaleButtons(
            callbackQuery.message.chat.id,
            callbackQuery.message.message_id
          );
        }
        return;
      }
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.cancelled
      );
      await editCallbackView(ctx, callbackQuery, {
        html: copy.messages.passwordCancelledHtml,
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
    action.kind === "status" ||
    action.kind === "subs" ||
    action.kind === "rmsub" ||
    action.kind === "rmsub_yes" ||
    action.kind === "pwd_cancel"
  ) {
    await handleAdminCallback(action, callbackQuery, ctx);
    return;
  }

  const copy = getCopy(ctx);

  switch (action.kind) {
    case "pending": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.pendingRefreshed
      );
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
          copy.toasts.promptAlreadyClosed
        );
      } else {
        ctx.events.emit("prompt.updated", cancelled);
        await ctx.markPromptCancelledOnTelegram(cancelled);
        await answerQuietly(
          ctx.telegram,
          callbackQuery.id,
          copy.toasts.cancelledPrompt(cancelled.shortId)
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
        copy.toasts.cancelledMultiplePrompts(count)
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
                    text: copy.buttons.unmuteNow,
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
      await answerQuietly(ctx.telegram, callbackQuery.id, copy.toasts.unmuted);
      await editCallbackView(ctx, callbackQuery, {
        html: copy.messages.unmutedHtml,
        replyMarkup: { inline_keyboard: [] },
      });
      return;
    }
    case "history": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.showingHistory(action.count)
      );
      await editCallbackView(
        ctx,
        callbackQuery,
        buildHistoryView(ctx, action.count)
      );
      return;
    }
    case "leave_cancel": {
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.cancelled
      );
      await editCallbackView(ctx, callbackQuery, {
        html: copy.messages.leaveCancelledHtml,
        replyMarkup: { inline_keyboard: [] },
      });
      return;
    }
    case "leave_yes": {
      const departingReceiver = await performReceiverLeave(ctx);
      await answerQuietly(
        ctx.telegram,
        callbackQuery.id,
        copy.toasts.unregistered
      );
      await editCallbackView(ctx, callbackQuery, {
        html: copy.messages.leaveDoneCallbackEditHtml,
        replyMarkup: { inline_keyboard: [] },
      });
      const sendDefault = async (): Promise<void> => {
        await ctx.telegram.sendMessage({
          chatId: ctx.chatId,
          text: copy.messages.leaveDoneCallbackFollowUpHtml,
          isPreformattedHtml: true,
          parseMode: "HTML",
          replyMarkup: { remove_keyboard: true },
        });
      };
      if (ctx.onLeaveStage !== undefined) {
        await ctx.onLeaveStage(sendDefault, departingReceiver);
        break;
      }
      await sendDefault();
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
const sendWithResolvedReplyKeyboard = async (
  ctx: CommandContext,
  text: string
): Promise<void> => {
  const replyMarkup =
    ctx.buildReplyKeyboard === undefined
      ? buildMainReplyKeyboard(ctx.isAdmin)
      : await ctx.buildReplyKeyboard();
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text,
    isPreformattedHtml: true,
    parseMode: "HTML",
    replyMarkup,
  });
};

const handleMetaOrUnknownCommand = async (
  cmd: string,
  args: string,
  fromButton: boolean,
  ctx: CommandContext
): Promise<void> => {
  const copy = getCopy(ctx);
  if (cmd === "start") {
    if (ctx.onAlreadyRegistered !== undefined) {
      await ctx.onAlreadyRegistered();
      return;
    }
    await sendWithResolvedReplyKeyboard(
      ctx,
      copy.messages.alreadyRegisteredHtml()
    );
    return;
  }
  if (cmd === "menu" || cmd === "help") {
    if (ctx.onHelp !== undefined) {
      await ctx.onHelp(cmd, args, fromButton);
      return;
    }
    await sendWithResolvedReplyKeyboard(ctx, copy.messages.helpHtml);
    return;
  }
  if (ctx.onUnknownCommand !== undefined) {
    await ctx.onUnknownCommand(cmd, args);
    return;
  }
  await ctx.telegram.sendMessage({
    chatId: ctx.chatId,
    text: copy.messages.unknownCommandHtml(escapeHtml(cmd)),
    isPreformattedHtml: true,
    parseMode: "HTML",
  });
};

export const handleOwnerCommand = async (
  text: string,
  ctx: CommandContext
): Promise<boolean> => {
  const parsed = resolveCommandFromText(text, ctx.extension);
  if (parsed === null) {
    return false;
  }
  const { cmd, args, fromButton } = parsed;

  switch (cmd) {
    case "ping":
    case "status": {
      await handleStatusCommand(ctx);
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
      await sendView(ctx, buildLeaveConfirmView(ctx));
      return true;
    }
    case "leave": {
      await handleLeave(ctx);
      return true;
    }
    case "subscribers":
    case "receivers": {
      await handleSubscribersCommand(ctx);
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
    default: {
      await handleMetaOrUnknownCommand(cmd, args, fromButton, ctx);
      return true;
    }
  }
};
