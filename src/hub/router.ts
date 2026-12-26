import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import {
  getConfigFilePath,
  loadConfigFile,
  saveConfigFile,
} from "../core/config.js";
import { formatDuration } from "../core/duration.js";
import {
  escapeHtml,
  splitCaptionForTelegram,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../core/format.js";
import type { Logger } from "../core/logger.js";
import {
  hashPassword,
  hasRegistrationPassword,
  verifyRegistrationPassword,
} from "../core/password.js";
import type {
  MessageAttachment,
  PromptRecord,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import {
  decodeCallbackData,
  decodeCommandCallback,
} from "../telegram/callback.js";
import type { TelegramClient } from "../telegram/client.js";
import { TelegramApiError } from "../telegram/errors.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../telegram/types.js";
import {
  buildHelpHtml,
  buildMainReplyKeyboard,
  handleCommandCallback,
  handleOwnerCommand,
  isKnownOwnerCommand,
  resolveCommandFromText,
} from "./commands.js";
import type { HubEventBus } from "./events.js";

const START_COMMAND_PATTERN =
  /^\/start(?:@[a-zA-Z0-9_]+)?(?:\s+(?<password>.*))?$/su;
const MAX_FAILED_PASSWORD_ATTEMPTS = 5;
const PASSWORD_LOCKOUT_MS = 15 * 60_000;
const DEFAULT_PASSWORD_ENTRY_TTL_MS = 5 * 60_000;
export const REGISTRATION_PASSWORD_HASH_STATE_KEY =
  "registration_password_hash";
export const REGISTRATION_PASSWORD_BASE_FINGERPRINT_STATE_KEY =
  "registration_password_base_fingerprint";

const computeRegistrationFingerprint = (
  config: Pick<
    ResolvedPulsegramConfig,
    "registrationPassword" | "registrationPasswordHash"
  >
): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        p: config.registrationPassword ?? null,
        h: config.registrationPasswordHash ?? null,
      })
    )
    .digest("hex");

export interface UpdateRouterOptions {
  readonly registrationConfig: Pick<
    ResolvedPulsegramConfig,
    "registrationPassword" | "registrationPasswordHash"
  >;
  readonly adminUserId?: number | undefined;
  readonly dataDir?: string | undefined;
  readonly passwordEntryTtlMs?: number | undefined;
  readonly startedAtMs: number;
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly events: HubEventBus;
  readonly logger: Logger;
}

export interface UpdateRouter {
  readonly handleUpdate: (update: TelegramUpdate) => Promise<void>;
  readonly markPromptClosedOnTelegram: (
    prompt: PromptRecord,
    footerLine: string
  ) => Promise<void>;
}

const isMessageNotModifiedError = (error: unknown): boolean =>
  error instanceof TelegramApiError &&
  error.statusCode === 400 &&
  /message is not modified/iu.test(error.description);

const extractAttachments = (msg: TelegramMessage): MessageAttachment[] => {
  const attachments: MessageAttachment[] = [];

  if (msg.photo !== undefined && msg.photo.length > 0) {
    const largest = msg.photo.at(-1);
    if (largest !== undefined) {
      attachments.push({
        fileId: largest.file_id,
        size: largest.file_size,
        type: "photo",
      });
    }
  }

  if (msg.document !== undefined) {
    attachments.push({
      fileId: msg.document.file_id,
      fileName: msg.document.file_name,
      mimeType: msg.document.mime_type,
      size: msg.document.file_size,
      type: "document",
    });
  }

  if (msg.audio !== undefined) {
    attachments.push({
      fileId: msg.audio.file_id,
      fileName: msg.audio.file_name,
      mimeType: msg.audio.mime_type,
      size: msg.audio.file_size,
      type: "audio",
    });
  }

  if (msg.voice !== undefined) {
    attachments.push({
      fileId: msg.voice.file_id,
      mimeType: msg.voice.mime_type,
      size: msg.voice.file_size,
      type: "voice",
    });
  }

  if (msg.video !== undefined) {
    attachments.push({
      fileId: msg.video.file_id,
      fileName: msg.video.file_name,
      mimeType: msg.video.mime_type,
      size: msg.video.file_size,
      type: "video",
    });
  }

  return attachments;
};

const isPrivateHumanMessage = (msg: TelegramMessage): boolean =>
  msg.chat.type === "private" &&
  msg.from !== undefined &&
  !msg.from.is_bot &&
  msg.from.id === msg.chat.id;

const isPrivateHumanCallback = (
  callbackQuery: TelegramCallbackQuery
): boolean => {
  if (callbackQuery.from.is_bot) {
    return false;
  }
  if (
    callbackQuery.message !== undefined &&
    (callbackQuery.message.chat.id !== callbackQuery.from.id ||
      callbackQuery.message.chat.type !== "private")
  ) {
    return false;
  }
  return true;
};

export const createUpdateRouter = (
  options: UpdateRouterOptions
): UpdateRouter => {
  const {
    registrationConfig,
    adminUserId,
    dataDir,
    passwordEntryTtlMs = DEFAULT_PASSWORD_ENTRY_TTL_MS,
    startedAtMs,
    repos,
    telegram,
    events,
    logger,
  } = options;
  const awaitingNewPasswordChats = new Map<
    number,
    {
      readonly expiresAt: number;
      readonly promptMessageId?: number | undefined;
    }
  >();
  const startupRegistrationFingerprint =
    computeRegistrationFingerprint(registrationConfig);
  const hasStartupPassword = hasRegistrationPassword(registrationConfig);
  let passwordUpdatedInProcess = false;

  const isAdminUser = (userId: number): boolean =>
    adminUserId !== undefined && userId === adminUserId;

  const stripStaleButtons = async (
    chatId: number,
    messageId: number
  ): Promise<void> => {
    try {
      await telegram.editMessageReplyMarkup({
        chatId,
        messageId,
        replyMarkup: { inline_keyboard: [] },
      });
    } catch (error) {
      if (!isMessageNotModifiedError(error)) {
        logger.debug("Ignored error stripping stale inline buttons", {
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const closePasswordPromptOnTelegram = async (
    chatId: number,
    promptMessageId: number,
    updatedHtml?: string
  ): Promise<boolean> => {
    if (updatedHtml === undefined) {
      await stripStaleButtons(chatId, promptMessageId);
      return true;
    }
    try {
      await telegram.editMessageText({
        chatId,
        messageId: promptMessageId,
        text: updatedHtml,
        parseMode: "HTML",
        isPreformattedHtml: true,
        replyMarkup: { inline_keyboard: [] },
      });
      return true;
    } catch (error) {
      if (isMessageNotModifiedError(error)) {
        return true;
      }
      logger.debug("Ignored error closing password prompt message", {
        chatId,
        messageId: promptMessageId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const clearAwaitingNewPassword = async (
    chatId: number,
    clearOptions?: {
      readonly updatedHtml?: string | undefined;
      readonly skipEdit?: boolean | undefined;
    }
  ): Promise<boolean> => {
    const existing = awaitingNewPasswordChats.get(chatId);
    awaitingNewPasswordChats.delete(chatId);
    if (
      existing?.promptMessageId === undefined ||
      clearOptions?.skipEdit === true
    ) {
      return false;
    }
    return await closePasswordPromptOnTelegram(
      chatId,
      existing.promptMessageId,
      clearOptions?.updatedHtml
    );
  };

  const startAwaitingNewPassword = (
    chatId: number,
    promptMessageId?: number
  ): void => {
    awaitingNewPasswordChats.set(chatId, {
      expiresAt: Date.now() + passwordEntryTtlMs,
      promptMessageId,
    });
  };

  const isAwaitingNewPassword = async (chatId: number): Promise<boolean> => {
    const existing = awaitingNewPasswordChats.get(chatId);
    if (existing === undefined) {
      return false;
    }
    if (Date.now() >= existing.expiresAt) {
      await clearAwaitingNewPassword(chatId, {
        updatedHtml: "Password change expired.",
      });
      return false;
    }
    return true;
  };

  const consumeMatchingPasswordPrompt = async (
    chatId: number,
    callbackMessageId?: number
  ): Promise<boolean> => {
    const existing = awaitingNewPasswordChats.get(chatId);
    if (existing === undefined) {
      return false;
    }
    if (Date.now() >= existing.expiresAt) {
      await clearAwaitingNewPassword(chatId, {
        updatedHtml: "Password change expired.",
      });
      return false;
    }
    if (
      existing.promptMessageId !== undefined &&
      callbackMessageId !== undefined &&
      existing.promptMessageId !== callbackMessageId
    ) {
      return false;
    }
    awaitingNewPasswordChats.delete(chatId);
    return true;
  };

  const getEffectiveRegistrationConfig = (): Pick<
    ResolvedPulsegramConfig,
    "registrationPassword" | "registrationPasswordHash"
  > => {
    const storedHash = repos.getState(REGISTRATION_PASSWORD_HASH_STATE_KEY);
    if (storedHash !== null && storedHash.length > 0) {
      if (passwordUpdatedInProcess || !hasStartupPassword) {
        return {
          registrationPassword: undefined,
          registrationPasswordHash: storedHash,
        };
      }
      const storedFingerprint = repos.getState(
        REGISTRATION_PASSWORD_BASE_FINGERPRINT_STATE_KEY
      );
      if (storedFingerprint === startupRegistrationFingerprint) {
        return {
          registrationPassword: undefined,
          registrationPasswordHash: storedHash,
        };
      }
    }
    return registrationConfig;
  };

  const updateRegistrationPassword = (newPassword: string): void => {
    logger.addSecret(newPassword);
    const newHash = hashPassword(newPassword);
    let syncedConfigJson = false;
    if (dataDir !== undefined && existsSync(getConfigFilePath(dataDir))) {
      try {
        const existingConfig = loadConfigFile(dataDir);
        saveConfigFile(dataDir, {
          ...existingConfig,
          registrationPasswordHash: newHash,
        });
        syncedConfigJson = true;
      } catch (error) {
        logger.debug("Could not sync updated password hash to config.json", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const baseFingerprint = syncedConfigJson
      ? computeRegistrationFingerprint({
          registrationPassword: registrationConfig.registrationPassword,
          registrationPasswordHash: newHash,
        })
      : startupRegistrationFingerprint;
    repos.setState(REGISTRATION_PASSWORD_HASH_STATE_KEY, newHash);
    repos.setState(
      REGISTRATION_PASSWORD_BASE_FINGERPRINT_STATE_KEY,
      baseFingerprint
    );
    passwordUpdatedInProcess = true;
    logger.info("Registration password updated by bot admin");
  };

  const tryDeletePasswordMessage = async (
    chatId: number,
    messageId: number
  ): Promise<void> => {
    try {
      await telegram.deleteMessage(chatId, messageId);
    } catch (error) {
      logger.debug("Could not delete password message on Telegram", {
        chatId,
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const markPromptClosedOnTelegram = async (
    prompt: PromptRecord,
    footerLine: string
  ): Promise<void> => {
    if (prompt.telegramMessageId === null) {
      return;
    }

    if (!prompt.editOnClose) {
      if (prompt.options !== null && prompt.options.length > 0) {
        await stripStaleButtons(prompt.chatId, prompt.telegramMessageId);
      }
      return;
    }

    const bodyBudget = Math.max(
      16,
      TELEGRAM_MAX_MESSAGE_LENGTH - footerLine.length - 2
    );
    const { captionHtml: safePromptHtml } = splitCaptionForTelegram(
      prompt.text,
      bodyBudget
    );
    const updatedHtml = `${safePromptHtml}\n\n${footerLine}`;
    try {
      await telegram.editMessageText({
        chatId: prompt.chatId,
        messageId: prompt.telegramMessageId,
        text: updatedHtml,
        parseMode: "HTML",
        isPreformattedHtml: true,
        replyMarkup: { inline_keyboard: [] },
      });
    } catch (error) {
      if (!isMessageNotModifiedError(error)) {
        logger.warn("Failed to edit closed prompt message on Telegram", {
          promptId: prompt.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const verifyAndRegisterUser = async (
    msg: TelegramMessage,
    candidatePassword: string
  ): Promise<void> => {
    const user = msg.from;
    if (user === undefined) {
      return;
    }

    await tryDeletePasswordMessage(msg.chat.id, msg.message_id);

    const isValid = verifyRegistrationPassword(
      candidatePassword,
      getEffectiveRegistrationConfig()
    );
    if (!isValid) {
      const failure = repos.recordFailedPasswordAttempt(user.id, {
        maxFailures: MAX_FAILED_PASSWORD_ATTEMPTS,
        lockoutMs: PASSWORD_LOCKOUT_MS,
      });
      if (failure.lockedUntilMs !== null) {
        logger.warn("Locked out user after repeated invalid passwords", {
          userId: user.id,
          lockedUntilMs: failure.lockedUntilMs,
        });
        await telegram.sendMessage({
          chatId: msg.chat.id,
          text: `Too many invalid attempts. Please wait ${formatDuration(PASSWORD_LOCKOUT_MS)} and send /start again.`,
          parseMode: "HTML",
        });
        return;
      }
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: "Invalid password. Please try again.",
        parseMode: "HTML",
      });
      return;
    }

    const receiver = repos.upsertReceiver({
      userId: user.id,
      username: user.username ?? null,
      firstName: user.first_name,
      lastName: user.last_name ?? null,
    });
    repos.clearRegistrationAttempt(user.id);
    events.emit("receiver.registered", receiver);
    logger.info("Registered new Telegram receiver", {
      userId: receiver.userId,
      username: receiver.username,
    });

    await telegram.sendMessage({
      chatId: msg.chat.id,
      text: `You are now registered! Your user ID is <code>${String(receiver.userId)}</code>.\n\n${buildHelpHtml()}`,
      isPreformattedHtml: true,
      parseMode: "HTML",
      replyMarkup: buildMainReplyKeyboard(isAdminUser(receiver.userId)),
    });
  };

  const handleUnregisteredMessage = async (
    msg: TelegramMessage
  ): Promise<void> => {
    const user = msg.from;
    if (user === undefined) {
      return;
    }

    if (!hasRegistrationPassword(getEffectiveRegistrationConfig())) {
      logger.debug(
        "Dropped message from unregistered user (no registration password configured)",
        { fromId: user.id }
      );
      return;
    }

    const attempt = repos.getRegistrationAttempt(user.id);
    if (
      attempt?.lockedUntilMs !== null &&
      attempt?.lockedUntilMs !== undefined &&
      attempt.lockedUntilMs > Date.now()
    ) {
      logger.debug("Dropped message from temporarily locked-out user", {
        fromId: user.id,
      });
      return;
    }

    const text = (msg.text ?? "").trim();
    const startMatch = START_COMMAND_PATTERN.exec(text);
    if (startMatch !== null) {
      const inlinePassword = startMatch.groups?.password?.trim();
      if (inlinePassword !== undefined && inlinePassword.length > 0) {
        await verifyAndRegisterUser(msg, inlinePassword);
        return;
      }
      repos.setAwaitingPassword(user.id, true);
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: "Welcome! Please send the registration password to subscribe.",
        parseMode: "HTML",
      });
      return;
    }

    if (attempt?.awaitingPassword === true && text.length > 0) {
      await verifyAndRegisterUser(msg, text);
      return;
    }

    logger.debug("Dropped unauthorized inbound message", {
      fromId: user.id,
      chatId: msg.chat.id,
    });
  };

  const refreshReceiverProfileIfChanged = (
    user: TelegramUser | undefined
  ): void => {
    if (user === undefined) {
      return;
    }
    const existing = repos.getReceiverById(user.id);
    if (existing === null) {
      return;
    }
    const nextUsername =
      user.username === undefined
        ? null
        : user.username.trim().replace(/^@+/u, "") || null;
    const nextFirst = user.first_name;
    const nextLast = user.last_name ?? null;
    if (
      existing.username !== nextUsername ||
      existing.firstName !== nextFirst ||
      existing.lastName !== nextLast
    ) {
      repos.upsertReceiver({
        userId: user.id,
        username: nextUsername,
        firstName: nextFirst,
        lastName: nextLast,
      });
    }
  };

  const handleCallbackQuery = async (
    callbackQuery: TelegramCallbackQuery
  ): Promise<void> => {
    if (
      !isPrivateHumanCallback(callbackQuery) ||
      !repos.isReceiverRegistered(callbackQuery.from.id)
    ) {
      logger.warn("Dropped unauthorized callback_query", {
        fromId: callbackQuery.from.id,
        chatId: callbackQuery.message?.chat.id ?? null,
      });
      return;
    }

    refreshReceiverProfileIfChanged(callbackQuery.from);

    const commandAction =
      callbackQuery.data === undefined
        ? null
        : decodeCommandCallback(callbackQuery.data);
    if (commandAction !== null) {
      await handleCommandCallback(commandAction, callbackQuery, {
        chatId: callbackQuery.from.id,
        isAdmin: isAdminUser(callbackQuery.from.id),
        startedAtMs,
        repos,
        telegram,
        events,
        logger,
        markPromptCancelledOnTelegram: async (prompt) => {
          await markPromptClosedOnTelegram(prompt, "<b>Cancelled</b>");
        },
        startAwaitingNewPassword,
        clearAwaitingNewPassword,
        consumeMatchingPasswordPrompt,
        stripStaleButtons,
        updateRegistrationPassword,
        tryDeletePasswordMessage,
      });
      return;
    }

    const parsed =
      callbackQuery.data === undefined
        ? null
        : decodeCallbackData(callbackQuery.data);
    if (parsed === null) {
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "Unrecognized button action.",
      });
      return;
    }

    const prompt = repos.getPromptByShortId(parsed.shortId);
    const chosenButton = prompt?.options?.[parsed.index];
    if (
      prompt === null ||
      chosenButton === undefined ||
      prompt.chatId !== callbackQuery.from.id
    ) {
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "This prompt is no longer active.",
      });
      if (callbackQuery.message !== undefined) {
        await stripStaleButtons(
          callbackQuery.message.chat.id,
          callbackQuery.message.message_id
        );
      }
      return;
    }

    const answered = repos.answerPromptIfPending(prompt.id, {
      answerText: chosenButton.label,
      answerValue: chosenButton.value,
      answerSource: "button",
      answerMessageId: callbackQuery.message?.message_id ?? null,
    });

    if (answered === null) {
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: "This prompt was already closed.",
      });
      if (callbackQuery.message !== undefined) {
        await stripStaleButtons(
          callbackQuery.message.chat.id,
          callbackQuery.message.message_id
        );
      }
      return;
    }

    await telegram.answerCallbackQuery({
      callbackQueryId: callbackQuery.id,
      text: `Selected: ${chosenButton.label}`,
    });

    const inbound = repos.insertMessage({
      direction: "inbound",
      telegramMessageId: null,
      chatId: callbackQuery.from.id,
      replyToMessageId: prompt.telegramMessageId,
      text: chosenButton.label,
      promptId: prompt.id,
    });
    events.emit("message.received", inbound);
    events.emit("prompt.updated", answered);

    await markPromptClosedOnTelegram(
      answered,
      `<b>Selected:</b> ${escapeHtml(chosenButton.label)}`
    );
  };

  const correlateMessageToPrompt = (
    msg: TelegramMessage,
    inboundText: string
  ): {
    readonly answeredPrompt: PromptRecord | null;
    readonly ambiguousCount: number;
  } => {
    const chatId = msg.chat.id;
    const replyToId = msg.reply_to_message?.message_id ?? null;

    if (replyToId !== null) {
      const targetPrompt = repos.getPromptByTelegramMessageId(
        replyToId,
        chatId
      );
      if (targetPrompt !== null && targetPrompt.status === "pending") {
        const answered = repos.answerPromptIfPending(targetPrompt.id, {
          answerText: inboundText,
          answerValue: inboundText,
          answerSource: "reply",
          answerMessageId: msg.message_id,
        });
        return { answeredPrompt: answered, ambiguousCount: 0 };
      }
      return { answeredPrompt: null, ambiguousCount: 0 };
    }

    if (inboundText.trim().length === 0) {
      return { answeredPrompt: null, ambiguousCount: 0 };
    }

    const pendingUnreplied = repos.listPendingUnrepliedPrompts(chatId);
    if (pendingUnreplied.length === 1) {
      const [onlyPrompt] = pendingUnreplied;
      if (onlyPrompt !== undefined) {
        const answered = repos.answerPromptIfPending(onlyPrompt.id, {
          answerText: inboundText,
          answerValue: inboundText,
          answerSource: "unreplied",
          answerMessageId: msg.message_id,
        });
        return { answeredPrompt: answered, ambiguousCount: 0 };
      }
      return { answeredPrompt: null, ambiguousCount: 0 };
    }

    return {
      answeredPrompt: null,
      ambiguousCount: pendingUnreplied.length > 1 ? pendingUnreplied.length : 0,
    };
  };

  const shouldInterceptOwnerCommand = (
    msg: TelegramMessage,
    text: string
  ): boolean => {
    const resolved = resolveCommandFromText(text);
    if (resolved === null) {
      return false;
    }
    if (resolved.fromButton) {
      return true;
    }
    const replyToId = msg.reply_to_message?.message_id ?? null;
    const isExplicitReplyToPendingPrompt =
      replyToId !== null &&
      repos.getPromptByTelegramMessageId(replyToId, msg.chat.id)?.status ===
        "pending";
    return !isExplicitReplyToPendingPrompt || isKnownOwnerCommand(text);
  };

  const handlePendingAdminPasswordInput = async (
    msg: TelegramMessage,
    userId: number,
    text: string
  ): Promise<boolean> => {
    if (!isAdminUser(userId) || !(await isAwaitingNewPassword(userId))) {
      return false;
    }

    const replyToId = msg.reply_to_message?.message_id ?? null;
    if (
      replyToId !== null &&
      repos.getPromptByTelegramMessageId(replyToId, msg.chat.id)?.status ===
        "pending"
    ) {
      return false;
    }

    const parsedCommand = resolveCommandFromText(text);
    if (
      parsedCommand !== null &&
      !parsedCommand.fromButton &&
      parsedCommand.cmd === "cancel" &&
      parsedCommand.args.trim().length === 0
    ) {
      const edited = await clearAwaitingNewPassword(userId, {
        updatedHtml: "Password change cancelled.",
      });
      if (!edited) {
        await telegram.sendMessage({
          chatId: msg.chat.id,
          text: "Password change cancelled.",
          parseMode: "HTML",
        });
      }
      return true;
    }

    if (isKnownOwnerCommand(text)) {
      const isPasswordCommand =
        parsedCommand !== null &&
        (parsedCommand.cmd === "password" ||
          parsedCommand.cmd === "setpassword");
      if (!isPasswordCommand) {
        await clearAwaitingNewPassword(userId, {
          updatedHtml: "Password change cancelled.",
        });
      }
      return false;
    }

    await tryDeletePasswordMessage(msg.chat.id, msg.message_id);
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: "Password cannot be empty. Send a new password or tap Cancel.",
        parseMode: "HTML",
      });
      return true;
    }
    updateRegistrationPassword(trimmed);
    await clearAwaitingNewPassword(userId, {
      updatedHtml: "<b>Change Registration Password</b>\nPassword updated.",
    });
    await telegram.sendMessage({
      chatId: msg.chat.id,
      text: "Registration password updated. New subscribers will need the new password to register.",
      parseMode: "HTML",
    });
    return true;
  };

  const handleInboundMessage = async (msg: TelegramMessage): Promise<void> => {
    if (!isPrivateHumanMessage(msg)) {
      logger.debug("Dropped non-private or bot inbound message", {
        fromId: msg.from?.id ?? null,
        chatId: msg.chat.id,
        chatType: msg.chat.type,
      });
      return;
    }

    const userId = msg.from?.id ?? 0;
    if (!repos.isReceiverRegistered(userId)) {
      await handleUnregisteredMessage(msg);
      return;
    }

    refreshReceiverProfileIfChanged(msg.from);

    const text = msg.text ?? msg.caption ?? "";
    if (await handlePendingAdminPasswordInput(msg, userId, text)) {
      return;
    }

    const isCommand = shouldInterceptOwnerCommand(msg, text);

    if (isCommand) {
      const handled = await handleOwnerCommand(text, {
        chatId: msg.chat.id,
        isAdmin: isAdminUser(userId),
        messageId: msg.message_id,
        startedAtMs,
        repos,
        telegram,
        events,
        logger,
        markPromptCancelledOnTelegram: async (prompt) => {
          await markPromptClosedOnTelegram(prompt, "<b>Cancelled</b>");
        },
        startAwaitingNewPassword,
        clearAwaitingNewPassword,
        consumeMatchingPasswordPrompt,
        stripStaleButtons,
        updateRegistrationPassword,
        tryDeletePasswordMessage,
      });
      if (handled) {
        return;
      }
    }

    const attachments = extractAttachments(msg);
    const { answeredPrompt, ambiguousCount } = correlateMessageToPrompt(
      msg,
      text
    );

    const record = repos.insertMessage({
      direction: "inbound",
      telegramMessageId: msg.message_id,
      chatId: msg.chat.id,
      replyToMessageId: msg.reply_to_message?.message_id ?? null,
      text: text.length > 0 ? text : null,
      attachments: attachments.length > 0 ? attachments : null,
      promptId: answeredPrompt?.id ?? null,
      createdAt: Date.now(),
    });

    events.emit("message.received", record);
    if (answeredPrompt !== null) {
      events.emit("prompt.updated", answeredPrompt);
      await markPromptClosedOnTelegram(
        answeredPrompt,
        `<b>Answered:</b> ${escapeHtml(text)}`
      );
      return;
    }

    if (ambiguousCount > 1) {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: `<b>${String(ambiguousCount)} prompts are waiting for a reply.</b> Please tap an inline button or swipe-reply directly to the prompt you want to answer (or send /pending).`,
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
    }
  };

  const handleUpdate = async (update: TelegramUpdate): Promise<void> => {
    if (update.callback_query !== undefined) {
      await handleCallbackQuery(update.callback_query);
      return;
    }
    if (update.message !== undefined) {
      await handleInboundMessage(update.message);
    }
  };

  return {
    handleUpdate,
    markPromptClosedOnTelegram,
  };
};
