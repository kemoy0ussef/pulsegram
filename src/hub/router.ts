import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import {
  createBotContextFactory,
  runWithMiddleware,
  sendBotMessage,
} from "../bot/context.js";
import type { BotContextFactory, BotHubHelpers } from "../bot/context.js";
import { resolveBotCopy } from "../bot/copy.js";
import type { BotFlowManager } from "../bot/flows.js";
import {
  buildCustomMainReplyKeyboard,
  buildUnregisteredReplyKeyboard,
  evaluateButtonVisibility,
  isAccessAllowed,
  resolveMenuButtonMatch,
} from "../bot/keyboard.js";
import { executeStageHook } from "../bot/stages.js";
import type { BotTaskRegistry } from "../bot/tasks.js";
import type {
  BeforeFinalizeDecision,
  BeforeRegisterDecision,
  BotActionDefinition,
  BotCommandDefinition,
  BotExtension,
} from "../bot/types.js";
import {
  getConfigFilePath,
  loadConfigFile,
  saveConfigFile,
} from "../core/config.js";
import { createValidationError } from "../core/errors.js";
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
  ReceiverRecord,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import {
  decodeCallbackData,
  decodeCommandCallback,
  decodeExtensionCallback,
} from "../telegram/callback.js";
import type { TelegramClient } from "../telegram/client.js";
import { TelegramApiError } from "../telegram/errors.js";
import type {
  ReplyKeyboardMarkup,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../telegram/types.js";
import {
  buildMainReplyKeyboard,
  handleCommandCallback,
  handleOwnerCommand,
  isKnownOwnerCommand,
  resolveCommandFromText,
} from "./commands.js";
import type { HubEventBus } from "./events.js";
import { formatArabicDuration, TG_PROMPT_FOOTERS } from "./messages.js";

const START_COMMAND_PATTERN =
  /^\/start(?:@[a-zA-Z0-9_]+)?(?:\s+(?<password>.*))?$/su;
const SLASH_COMMAND_PATTERN =
  /^\/(?<cmd>[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+(?<args>.*))?$/su;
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
  readonly extension?: BotExtension | undefined;
  readonly tasks?: BotTaskRegistry | undefined;
  readonly flows?: BotFlowManager | undefined;
  readonly hubHelpers?: BotHubHelpers | undefined;
  readonly consumeCallbackAnswered?:
    | ((callbackQueryId: string) => boolean)
    | undefined;
}

export interface UpdateRouter {
  readonly handleUpdate: (update: TelegramUpdate) => Promise<void>;
  readonly markPromptClosedOnTelegram: (
    prompt: PromptRecord,
    footerLine: string
  ) => Promise<void>;
  readonly notifyRemovedByAdmin: (
    targetUserId: number,
    removedByAdminId?: number,
    removedReceiver?: ReceiverRecord | null
  ) => Promise<void>;
  readonly setExtension: (nextExtension: BotExtension | undefined) => void;
  readonly getExtension: () => BotExtension | undefined;
  readonly buildReplyKeyboardForChat: (
    chatId: number,
    user?: TelegramUser | null
  ) => Promise<ReplyKeyboardMarkup | undefined>;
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

const parseSlashCommand = (
  text: string
): { readonly cmd: string; readonly args: string } | null => {
  const match = SLASH_COMMAND_PATTERN.exec(text.trim());
  const cmd = match?.groups?.cmd?.toLowerCase();
  if (cmd === undefined) {
    return null;
  }
  return { cmd, args: match?.groups?.args ?? "" };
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
    tasks,
    flows,
    hubHelpers,
    consumeCallbackAnswered,
  } = options;
  let extension: BotExtension | undefined = options.extension;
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

  let copy = resolveBotCopy(extension);

  const customCommandsByName = new Map<string, BotCommandDefinition>();
  const customActionsById = new Map<string, BotActionDefinition>();

  const fallbackHubHelpers: BotHubHelpers = {
    send: async () => {
      await Promise.resolve();
      throw createValidationError(
        "Hub send helper is not available in this router"
      );
    },
    broadcast: async () => {
      await Promise.resolve();
      throw createValidationError(
        "Hub broadcast helper is not available in this router"
      );
    },
    listReceivers: async () => {
      await Promise.resolve();
      return repos.listReceivers();
    },
    removeReceiver: async () => {
      await Promise.resolve();
      throw createValidationError(
        "Hub removeReceiver helper is not available in this router"
      );
    },
    getStatus: async () => {
      await Promise.resolve();
      throw createValidationError(
        "Hub getStatus helper is not available in this router"
      );
    },
  };

  let ctxFactory: BotContextFactory | undefined;

  const setExtension = (nextExtension: BotExtension | undefined): void => {
    extension = nextExtension;
    copy = resolveBotCopy(extension);
    flows?.updateCopy(copy);

    customCommandsByName.clear();
    for (const cmd of extension?.commands ?? []) {
      customCommandsByName.set(cmd.name.trim().toLowerCase(), cmd);
    }

    customActionsById.clear();
    for (const action of extension?.actions ?? []) {
      customActionsById.set(action.id, action);
    }

    ctxFactory =
      flows === undefined
        ? undefined
        : createBotContextFactory({
            extension,
            repos,
            telegram,
            flows,
            logger,
            isAdminUser,
            hubHelpers: hubHelpers ?? fallbackHubHelpers,
          });
  };

  setExtension(options.extension);

  const getExtension = (): BotExtension | undefined => extension;

  const buildReplyKeyboardForUser = async (
    chatId: number,
    user: TelegramUser | null
  ): Promise<ReplyKeyboardMarkup | undefined> => {
    if (extension === undefined || ctxFactory === undefined) {
      return buildMainReplyKeyboard(isAdminUser(chatId));
    }
    const visCtx = ctxFactory.createVisibilityContext(chatId, user);
    return await buildCustomMainReplyKeyboard(extension, visCtx);
  };

  const buildReplyKeyboardForChat = async (
    chatId: number,
    user: TelegramUser | null = null
  ): Promise<ReplyKeyboardMarkup | undefined> => {
    if (repos.isReceiverRegistered(chatId)) {
      return await buildReplyKeyboardForUser(chatId, user);
    }
    if (extension === undefined || ctxFactory === undefined) {
      return undefined;
    }
    const visCtx = ctxFactory.createVisibilityContext(chatId, user);
    return await buildUnregisteredReplyKeyboard(extension, visCtx);
  };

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
        updatedHtml: copy.messages.passwordExpiredHtml,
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
        updatedHtml: copy.messages.passwordExpiredHtml,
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

  const buildUnregisteredKeyboardForUser = async (
    chatId: number,
    user: TelegramUser | null
  ): Promise<ReplyKeyboardMarkup | undefined> => {
    if (extension === undefined || ctxFactory === undefined) {
      return undefined;
    }
    const visCtx = ctxFactory.createVisibilityContext(chatId, user);
    return await buildUnregisteredReplyKeyboard(extension, visCtx);
  };

  const runRemovedByAdminStage = async (
    targetUserId: number,
    removedByAdminId: number | undefined,
    sendDefault: () => Promise<void>,
    removedReceiver?: ReceiverRecord | null
  ): Promise<void> => {
    const hook = extension?.stages?.removedByAdmin;
    if (hook === undefined || ctxFactory === undefined) {
      await sendDefault();
      return;
    }
    const controller = new AbortController();
    const ctx = ctxFactory.createLeaveContext(
      targetUserId,
      null,
      "admin",
      removedByAdminId,
      controller.signal,
      removedReceiver
    );
    await executeStageHook({
      extension,
      hook,
      ctx,
      telegram,
      sendDefault,
      defaultReplyMarkup: { remove_keyboard: true },
    });
  };

  const notifyRemovedByAdmin = async (
    targetUserId: number,
    removedByAdminId?: number,
    removedReceiver?: ReceiverRecord | null
  ): Promise<void> => {
    tasks?.cancelChat(targetUserId);
    flows?.cancelChatWaiter(targetUserId);
    await clearAwaitingNewPassword(targetUserId, {
      updatedHtml: copy.messages.passwordCancelledHtml,
    });
    repos.clearRegistrationAttempt(targetUserId);
    const sendDefault = async (): Promise<void> => {
      try {
        await telegram.sendMessage({
          chatId: targetUserId,
          text: copy.messages.removedByAdminNoticeHtml,
          isPreformattedHtml: true,
          parseMode: "HTML",
          replyMarkup: { remove_keyboard: true },
        });
      } catch (error) {
        logger.debug("Could not notify removed subscriber on Telegram", {
          targetUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    await runRemovedByAdminStage(
      targetUserId,
      removedByAdminId,
      sendDefault,
      removedReceiver
    );
  };

  const finalizeRegistration = async (
    msg: TelegramMessage,
    user: TelegramUser,
    startPayload: string | undefined,
    signal: AbortSignal
  ): Promise<void> => {
    const beforeFinalize = extension?.registration?.beforeFinalizeRegister;
    if (beforeFinalize !== undefined && ctxFactory !== undefined) {
      const startCtx = ctxFactory.createStartContext(msg, startPayload, signal);
      let decision: BeforeFinalizeDecision | undefined;
      await runWithMiddleware(extension, startCtx, async () => {
        decision = await beforeFinalize(startCtx);
      });
      if (decision === undefined) {
        // Fail closed on thrown error
        return;
      }
      if (decision.action === "deny") {
        repos.clearRegistrationAttempt(user.id);
        if (decision.message !== undefined) {
          await sendBotMessage(telegram, msg.chat.id, decision.message);
        }
        return;
      }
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

    const replyMarkup = await buildReplyKeyboardForUser(receiver.userId, user);
    const sendDefault = async (): Promise<void> => {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: copy.messages.registrationSuccessHtml(receiver.userId),
        isPreformattedHtml: true,
        parseMode: "HTML",
        replyMarkup,
      });
    };

    const afterHook = extension?.stages?.afterRegister;
    if (afterHook !== undefined && ctxFactory !== undefined) {
      const regCtx = ctxFactory.createRegistrationContext(
        msg,
        receiver,
        signal
      );
      await executeStageHook({
        extension,
        hook: afterHook,
        ctx: regCtx,
        telegram,
        sendDefault,
        defaultReplyMarkup: replyMarkup,
      });
      return;
    }

    await sendDefault();
  };

  const verifyAndRegisterUser = async (
    msg: TelegramMessage,
    candidatePassword: string,
    startPayload?: string,
    signal: AbortSignal = new AbortController().signal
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
        const sendDefault = async (): Promise<void> => {
          await telegram.sendMessage({
            chatId: msg.chat.id,
            text: copy.messages.registrationLockoutHtml(
              formatArabicDuration(PASSWORD_LOCKOUT_MS)
            ),
            isPreformattedHtml: true,
            parseMode: "HTML",
          });
        };
        const lockoutHook = extension?.stages?.passwordLockout;
        if (lockoutHook !== undefined && ctxFactory !== undefined) {
          const msgCtx = ctxFactory.createMessageContext(msg, "", signal);
          await executeStageHook({
            extension,
            hook: lockoutHook,
            ctx: msgCtx,
            telegram,
            sendDefault,
          });
          return;
        }
        await sendDefault();
        return;
      }

      const sendDefault = async (): Promise<void> => {
        await telegram.sendMessage({
          chatId: msg.chat.id,
          text: copy.messages.registrationInvalidPasswordHtml,
          isPreformattedHtml: true,
          parseMode: "HTML",
        });
      };
      const invalidHook = extension?.stages?.invalidPassword;
      if (invalidHook !== undefined && ctxFactory !== undefined) {
        const msgCtx = ctxFactory.createMessageContext(msg, "", signal);
        await executeStageHook({
          extension,
          hook: invalidHook,
          ctx: msgCtx,
          telegram,
          sendDefault,
        });
        return;
      }
      await sendDefault();
      return;
    }

    await finalizeRegistration(msg, user, startPayload, signal);
  };

  const tryHandleCustomMenuButton = async (
    msg: TelegramMessage,
    text: string
  ): Promise<boolean> => {
    if (
      extension === undefined ||
      tasks === undefined ||
      ctxFactory === undefined
    ) {
      return false;
    }
    const menuMatch = resolveMenuButtonMatch(text, extension);
    if (menuMatch?.kind !== "custom") {
      return false;
    }
    const visCtx = ctxFactory.createVisibilityContext(
      msg.chat.id,
      msg.from ?? null
    );
    const visible = await evaluateButtonVisibility(
      menuMatch.button.visibility,
      visCtx
    );
    if (!visible) {
      return false;
    }
    const { button } = menuMatch;
    const activeCtxFactory = ctxFactory;
    const activeExtension = extension;
    tasks.launch(
      msg.chat.id,
      button.concurrency ?? "cancel-previous",
      async (signal) => {
        const ctx = activeCtxFactory.createCommandContext(
          msg,
          button.id,
          "",
          true,
          signal
        );
        await runWithMiddleware(activeExtension, ctx, async () => {
          await button.handler(ctx);
        });
      }
    );
    return true;
  };

  const tryHandleCustomSlashCommand = async (
    msg: TelegramMessage,
    text: string,
    state: { readonly isRegistered: boolean; readonly isAdmin: boolean },
    optionsCmd?: { readonly excludeStart?: boolean | undefined }
  ): Promise<boolean> => {
    if (
      extension === undefined ||
      tasks === undefined ||
      ctxFactory === undefined
    ) {
      return false;
    }
    const parsed = parseSlashCommand(text);
    if (parsed === null) {
      return false;
    }
    if (optionsCmd?.excludeStart === true && parsed.cmd === "start") {
      return false;
    }
    const cmdDef = customCommandsByName.get(parsed.cmd);
    if (cmdDef === undefined) {
      return false;
    }

    if (!isAccessAllowed(cmdDef.access, state, "registered")) {
      if (state.isRegistered && cmdDef.access === "admin" && !state.isAdmin) {
        await telegram.sendMessage({
          chatId: msg.chat.id,
          text: copy.messages.adminOnlyHtml,
          isPreformattedHtml: true,
          parseMode: "HTML",
        });
        return true;
      }
      return false;
    }

    const activeCtxFactory = ctxFactory;
    const activeExtension = extension;
    tasks.launch(
      msg.chat.id,
      cmdDef.concurrency ?? "cancel-previous",
      async (signal) => {
        const ctx = activeCtxFactory.createCommandContext(
          msg,
          parsed.cmd,
          parsed.args,
          false,
          signal
        );
        await runWithMiddleware(activeExtension, ctx, async () => {
          await cmdDef.handler(ctx);
        });
      }
    );
    return true;
  };

  const tryHandleUnregisteredExtension = async (
    msg: TelegramMessage
  ): Promise<boolean> => {
    const rawText = msg.text ?? msg.caption ?? "";
    if (START_COMMAND_PATTERN.test(rawText.trim())) {
      if (msg.from !== undefined) {
        flows?.cancelChatWaiter(msg.from.id);
      }
      return false;
    }
    if (await tryHandleCustomMenuButton(msg, rawText)) {
      return true;
    }
    if (
      await tryHandleCustomSlashCommand(
        msg,
        rawText,
        { isRegistered: false, isAdmin: false },
        { excludeStart: true }
      )
    ) {
      return true;
    }
    if (flows !== undefined && (await flows.tryHandleMessage(msg, rawText))) {
      return true;
    }
    return false;
  };

  const sendPasswordPromptStage = async (
    msg: TelegramMessage,
    user: TelegramUser,
    startPayload: string | undefined,
    signal: AbortSignal
  ): Promise<void> => {
    repos.setAwaitingPassword(user.id, true);
    const unregKb = await buildUnregisteredKeyboardForUser(msg.chat.id, user);
    const sendDefault = async (): Promise<void> => {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: copy.messages.registrationWelcomeHtml,
        isPreformattedHtml: true,
        parseMode: "HTML",
        replyMarkup: unregKb,
      });
    };
    const promptHook = extension?.stages?.beforeRegisterPrompt;
    if (promptHook !== undefined && ctxFactory !== undefined) {
      const startCtx = ctxFactory.createStartContext(msg, startPayload, signal);
      await executeStageHook({
        extension,
        hook: promptHook,
        ctx: startCtx,
        telegram,
        sendDefault,
        defaultReplyMarkup: unregKb,
      });
      return;
    }
    await sendDefault();
  };

  const applyBeforeRegisterDecision = async (
    decision: BeforeRegisterDecision,
    msg: TelegramMessage,
    user: TelegramUser,
    startPayload: string | undefined,
    regMode: "password" | "open",
    signal: AbortSignal
  ): Promise<void> => {
    if (decision.action === "handled") {
      return;
    }
    if (decision.action === "deny") {
      repos.clearRegistrationAttempt(user.id);
      if (decision.message !== undefined) {
        await sendBotMessage(telegram, msg.chat.id, decision.message);
      }
      return;
    }
    if (decision.action === "allow") {
      if (decision.skipPassword === true || regMode === "open") {
        await finalizeRegistration(msg, user, startPayload, signal);
        return;
      }
      if (!hasRegistrationPassword(getEffectiveRegistrationConfig())) {
        logger.warn(
          "beforeRegister requested password verification, but no registration password is configured",
          { fromId: user.id }
        );
        return;
      }
      if (startPayload !== undefined) {
        await verifyAndRegisterUser(msg, startPayload, startPayload, signal);
        return;
      }
      await sendPasswordPromptStage(msg, user, startPayload, signal);
      return;
    }
    // action === "require_password"
    if (!hasRegistrationPassword(getEffectiveRegistrationConfig())) {
      logger.warn(
        "beforeRegister requested password verification, but no registration password is configured",
        { fromId: user.id }
      );
      return;
    }
    if (decision.ignoreStartPayload !== true && startPayload !== undefined) {
      await verifyAndRegisterUser(msg, startPayload, startPayload, signal);
      return;
    }
    repos.setAwaitingPassword(user.id, true);
    if (decision.promptMessage !== undefined) {
      const unregKb = await buildUnregisteredKeyboardForUser(msg.chat.id, user);
      await sendBotMessage(
        telegram,
        msg.chat.id,
        decision.promptMessage,
        unregKb
      );
      return;
    }
    await sendPasswordPromptStage(msg, user, startPayload, signal);
  };

  const runUnregisteredStartWithExtension = async (
    msg: TelegramMessage,
    user: TelegramUser,
    startPayload: string | undefined,
    signal: AbortSignal
  ): Promise<void> => {
    const regMode = extension?.registration?.mode ?? "password";
    const beforeRegister = extension?.registration?.beforeRegister;

    if (beforeRegister !== undefined && ctxFactory !== undefined) {
      const startCtx = ctxFactory.createStartContext(msg, startPayload, signal);
      let decision: BeforeRegisterDecision | undefined;
      await runWithMiddleware(extension, startCtx, async () => {
        decision = await beforeRegister(startCtx);
      });
      if (decision !== undefined) {
        await applyBeforeRegisterDecision(
          decision,
          msg,
          user,
          startPayload,
          regMode,
          signal
        );
      }
      return;
    }

    if (regMode === "open") {
      await finalizeRegistration(msg, user, startPayload, signal);
      return;
    }

    if (!hasRegistrationPassword(getEffectiveRegistrationConfig())) {
      logger.debug(
        "Dropped message from unregistered user (no registration password configured)",
        { fromId: user.id }
      );
      return;
    }

    if (startPayload !== undefined) {
      await verifyAndRegisterUser(msg, startPayload, startPayload, signal);
      return;
    }

    await sendPasswordPromptStage(msg, user, startPayload, signal);
  };

  const handleUnregisteredStartCommand = async (
    msg: TelegramMessage,
    user: TelegramUser,
    startPayload: string | undefined
  ): Promise<void> => {
    if (extension !== undefined && tasks !== undefined) {
      tasks.launch(user.id, "cancel-previous", async (signal) => {
        await runUnregisteredStartWithExtension(
          msg,
          user,
          startPayload,
          signal
        );
      });
      return;
    }
    if (!hasRegistrationPassword(getEffectiveRegistrationConfig())) {
      logger.debug(
        "Dropped message from unregistered user (no registration password configured)",
        { fromId: user.id }
      );
      return;
    }
    if (startPayload !== undefined) {
      await verifyAndRegisterUser(msg, startPayload, startPayload);
      return;
    }
    repos.setAwaitingPassword(user.id, true);
    await telegram.sendMessage({
      chatId: msg.chat.id,
      text: copy.messages.registrationWelcomeHtml,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
  };

  const tryRunUnregisteredMessageStage = (
    msg: TelegramMessage,
    user: TelegramUser
  ): boolean => {
    const unregHook = extension?.stages?.unregisteredMessage;
    if (
      unregHook === undefined ||
      tasks === undefined ||
      ctxFactory === undefined
    ) {
      return false;
    }
    const rawText = msg.text ?? msg.caption ?? "";
    const activeCtxFactory = ctxFactory;
    const activeExtension = extension;
    tasks.launch(user.id, "cancel-previous", async (signal) => {
      const unregKb = await buildUnregisteredKeyboardForUser(msg.chat.id, user);
      const msgCtx = activeCtxFactory.createMessageContext(
        msg,
        rawText,
        signal
      );
      await executeStageHook({
        extension: activeExtension,
        hook: unregHook,
        ctx: msgCtx,
        telegram,
        sendDefault: async () => {
          await Promise.resolve();
        },
        defaultReplyMarkup: unregKb,
      });
    });
    return true;
  };

  const tryHandleAwaitingPasswordInput = async (
    msg: TelegramMessage,
    user: TelegramUser,
    text: string,
    awaitingPassword: boolean | undefined
  ): Promise<boolean> => {
    if (
      awaitingPassword !== true ||
      text.length === 0 ||
      !hasRegistrationPassword(getEffectiveRegistrationConfig())
    ) {
      return false;
    }
    if (extension !== undefined && tasks !== undefined) {
      tasks.launch(user.id, "cancel-previous", async (signal) => {
        await verifyAndRegisterUser(msg, text, undefined, signal);
      });
      return true;
    }
    await verifyAndRegisterUser(msg, text);
    return true;
  };

  const handleUnregisteredMessage = async (
    msg: TelegramMessage
  ): Promise<void> => {
    const user = msg.from;
    if (user === undefined || (await tryHandleUnregisteredExtension(msg))) {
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
      const rawPayload = startMatch.groups?.password?.trim();
      const startPayload =
        rawPayload !== undefined && rawPayload.length > 0
          ? rawPayload
          : undefined;
      await handleUnregisteredStartCommand(msg, user, startPayload);
      return;
    }

    if (
      await tryHandleAwaitingPasswordInput(
        msg,
        user,
        text,
        attempt?.awaitingPassword
      )
    ) {
      return;
    }

    if (tryRunUnregisteredMessageStage(msg, user)) {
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

  const handleExtensionCallback = async (
    callbackQuery: TelegramCallbackQuery,
    extCallback: {
      readonly actionId: string;
      readonly payload?: string | undefined;
    },
    isRegistered: boolean,
    isAdmin: boolean
  ): Promise<void> => {
    const actionDef = customActionsById.get(extCallback.actionId);
    if (actionDef === undefined) {
      if (isRegistered) {
        await telegram.answerCallbackQuery({
          callbackQueryId: callbackQuery.id,
          text: copy.toasts.unrecognizedButton,
        });
      }
      return;
    }

    if (
      !isAccessAllowed(
        actionDef.access,
        { isRegistered, isAdmin },
        "registered"
      )
    ) {
      if (!isRegistered) {
        return;
      }
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text:
          actionDef.access === "admin" && !isAdmin
            ? copy.toasts.adminOnly
            : copy.toasts.unrecognizedButton,
      });
      return;
    }

    if (isRegistered) {
      refreshReceiverProfileIfChanged(callbackQuery.from);
    }

    if (tasks === undefined || ctxFactory === undefined) {
      return;
    }

    const activeCtxFactory = ctxFactory;
    const activeExtension = extension;
    const { started } = tasks.launch(
      callbackQuery.from.id,
      actionDef.concurrency ?? "cancel-previous",
      async (signal) => {
        const { ctx, ensureAnswered } = activeCtxFactory.createCallbackContext(
          callbackQuery,
          extCallback.actionId,
          extCallback.payload,
          signal
        );
        try {
          await runWithMiddleware(activeExtension, ctx, async () => {
            await actionDef.handler(ctx);
          });
        } finally {
          if (consumeCallbackAnswered?.(callbackQuery.id) !== true) {
            await ensureAnswered();
          }
        }
      }
    );
    if (!started) {
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
      });
    }
  };

  const handleStandardPromptCallback = async (
    callbackQuery: TelegramCallbackQuery
  ): Promise<void> => {
    const parsed =
      callbackQuery.data === undefined
        ? null
        : decodeCallbackData(callbackQuery.data);
    if (parsed === null) {
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackQuery.id,
        text: copy.toasts.unrecognizedButton,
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
        text: copy.toasts.promptInactive,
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
        text: copy.toasts.promptAlreadyClosed,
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
      text: copy.toasts.selectedOption(chosenButton.label),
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
      TG_PROMPT_FOOTERS.selected(escapeHtml(chosenButton.label))
    );
  };

  const handleCallbackQuery = async (
    callbackQuery: TelegramCallbackQuery
  ): Promise<void> => {
    if (!isPrivateHumanCallback(callbackQuery)) {
      logger.warn("Dropped unauthorized callback_query", {
        fromId: callbackQuery.from.id,
        chatId: callbackQuery.message?.chat.id ?? null,
      });
      return;
    }

    if (flows !== undefined && (await flows.tryHandleCallback(callbackQuery))) {
      return;
    }

    const isRegistered = repos.isReceiverRegistered(callbackQuery.from.id);
    const isAdmin = isRegistered && isAdminUser(callbackQuery.from.id);

    const extCallback =
      callbackQuery.data === undefined
        ? null
        : decodeExtensionCallback(callbackQuery.data);
    if (extCallback !== null) {
      await handleExtensionCallback(
        callbackQuery,
        extCallback,
        isRegistered,
        isAdmin
      );
      return;
    }

    if (!isRegistered) {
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
        extension,
        copy,
        onCancelChatTasks: (targetChatId) => {
          tasks?.cancelChat(targetChatId);
          flows?.cancelChatWaiter(targetChatId);
        },
        onLeaveStage: async (sendDefault, removedReceiver) => {
          const hook = extension?.stages?.leave;
          if (hook === undefined || ctxFactory === undefined) {
            await sendDefault();
            return;
          }
          const activeCtxFactory = ctxFactory;
          const activeExtension = extension;
          if (tasks !== undefined) {
            tasks.launch(callbackQuery.from.id, "parallel", async (signal) => {
              const ctx = activeCtxFactory.createLeaveContext(
                callbackQuery.from.id,
                callbackQuery.from,
                "self",
                undefined,
                signal,
                removedReceiver
              );
              await executeStageHook({
                extension: activeExtension,
                hook,
                ctx,
                telegram,
                sendDefault,
                defaultReplyMarkup: { remove_keyboard: true },
              });
            });
            return;
          }
          const ctx = ctxFactory.createLeaveContext(
            callbackQuery.from.id,
            callbackQuery.from,
            "self",
            undefined,
            new AbortController().signal,
            removedReceiver
          );
          await executeStageHook({
            extension,
            hook,
            ctx,
            telegram,
            sendDefault,
            defaultReplyMarkup: { remove_keyboard: true },
          });
        },
        onRemovedByAdminStage: async (
          targetUserId,
          sendDefault,
          removedReceiver
        ) => {
          await runRemovedByAdminStage(
            targetUserId,
            callbackQuery.from.id,
            sendDefault,
            removedReceiver
          );
        },
        markPromptCancelledOnTelegram: async (prompt) => {
          await markPromptClosedOnTelegram(prompt, TG_PROMPT_FOOTERS.cancelled);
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

    await handleStandardPromptCallback(callbackQuery);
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

  const checkAdminPasswordEscape = async (
    userId: number,
    text: string,
    parsedCommand: ReturnType<typeof resolveCommandFromText>
  ): Promise<boolean> => {
    const customButtonMatch = resolveMenuButtonMatch(text, extension);
    const parsedSlash = parseSlashCommand(text);
    const isCustomEscape =
      customButtonMatch?.kind === "custom" ||
      (parsedSlash !== null && customCommandsByName.has(parsedSlash.cmd));
    if (isCustomEscape) {
      await clearAwaitingNewPassword(userId, {
        updatedHtml: copy.messages.passwordCancelledHtml,
      });
      return true;
    }
    if (isKnownOwnerCommand(text, extension)) {
      const isPasswordCommand =
        parsedCommand !== null &&
        (parsedCommand.cmd === "password" ||
          parsedCommand.cmd === "setpassword");
      if (!isPasswordCommand) {
        await clearAwaitingNewPassword(userId, {
          updatedHtml: copy.messages.passwordCancelledHtml,
        });
      }
      return true;
    }
    return false;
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

    const parsedCommand = resolveCommandFromText(text, extension);
    if (
      parsedCommand !== null &&
      !parsedCommand.fromButton &&
      parsedCommand.cmd === "cancel" &&
      parsedCommand.args.trim().length === 0
    ) {
      const edited = await clearAwaitingNewPassword(userId, {
        updatedHtml: copy.messages.passwordCancelledHtml,
      });
      if (!edited) {
        await telegram.sendMessage({
          chatId: msg.chat.id,
          text: copy.messages.passwordCancelledHtml,
          isPreformattedHtml: true,
          parseMode: "HTML",
        });
      }
      return true;
    }

    if (await checkAdminPasswordEscape(userId, text, parsedCommand)) {
      return false;
    }

    await tryDeletePasswordMessage(msg.chat.id, msg.message_id);
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: copy.messages.passwordEmptyHtml,
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
      return true;
    }
    updateRegistrationPassword(trimmed);
    await clearAwaitingNewPassword(userId, {
      updatedHtml: copy.messages.passwordUpdatedEditHtml,
    });
    await telegram.sendMessage({
      chatId: msg.chat.id,
      text: copy.messages.passwordUpdatedMessageHtml,
      isPreformattedHtml: true,
      parseMode: "HTML",
    });
    return true;
  };

  const buildCommandContext = (msg: TelegramMessage, userId: number) => ({
    chatId: msg.chat.id,
    isAdmin: isAdminUser(userId),
    messageId: msg.message_id,
    startedAtMs,
    repos,
    telegram,
    events,
    logger,
    extension,
    copy,
    buildReplyKeyboard: async () =>
      await buildReplyKeyboardForUser(msg.chat.id, msg.from ?? null),
    onCancelChatTasks: (targetChatId: number) => {
      tasks?.cancelChat(targetChatId);
      flows?.cancelChatWaiter(targetChatId);
    },
    onAlreadyRegistered:
      extension?.stages?.alreadyRegistered === undefined ||
      ctxFactory === undefined
        ? undefined
        : async () => {
            const activeExt = extension;
            const activeCtxFactory = ctxFactory;
            const hook = activeExt?.stages?.alreadyRegistered;
            if (activeCtxFactory === undefined || hook === undefined) {
              return;
            }
            const replyMarkup = await buildReplyKeyboardForUser(
              msg.chat.id,
              msg.from ?? null
            );
            const sendDefault = async (): Promise<void> => {
              await telegram.sendMessage({
                chatId: msg.chat.id,
                text: copy.messages.alreadyRegisteredHtml(),
                isPreformattedHtml: true,
                parseMode: "HTML",
                replyMarkup,
              });
            };
            const rawPayload = START_COMMAND_PATTERN.exec(
              (msg.text ?? "").trim()
            )?.groups?.password?.trim();
            const startPayload =
              rawPayload !== undefined && rawPayload.length > 0
                ? rawPayload
                : undefined;
            if (tasks !== undefined) {
              tasks.launch(msg.chat.id, "cancel-previous", async (signal) => {
                const startCtx = activeCtxFactory.createStartContext(
                  msg,
                  startPayload,
                  signal
                );
                await executeStageHook({
                  extension: activeExt,
                  hook,
                  ctx: startCtx,
                  telegram,
                  sendDefault,
                  defaultReplyMarkup: replyMarkup,
                });
              });
              return;
            }
            const startCtx = activeCtxFactory.createStartContext(
              msg,
              startPayload,
              new AbortController().signal
            );
            await executeStageHook({
              extension: activeExt,
              hook,
              ctx: startCtx,
              telegram,
              sendDefault,
              defaultReplyMarkup: replyMarkup,
            });
          },
    onHelp:
      extension?.stages?.help === undefined || ctxFactory === undefined
        ? undefined
        : async (cmd: string, args: string, fromButton: boolean) => {
            const activeExt = extension;
            const activeCtxFactory = ctxFactory;
            const hook = activeExt?.stages?.help;
            if (activeCtxFactory === undefined || hook === undefined) {
              return;
            }
            const replyMarkup = await buildReplyKeyboardForUser(
              msg.chat.id,
              msg.from ?? null
            );
            const sendDefault = async (): Promise<void> => {
              await telegram.sendMessage({
                chatId: msg.chat.id,
                text: copy.messages.helpHtml,
                isPreformattedHtml: true,
                parseMode: "HTML",
                replyMarkup,
              });
            };
            if (tasks !== undefined) {
              tasks.launch(msg.chat.id, "cancel-previous", async (signal) => {
                const cmdCtx = activeCtxFactory.createCommandContext(
                  msg,
                  cmd,
                  args,
                  fromButton,
                  signal
                );
                await executeStageHook({
                  extension: activeExt,
                  hook,
                  ctx: cmdCtx,
                  telegram,
                  sendDefault,
                  defaultReplyMarkup: replyMarkup,
                });
              });
              return;
            }
            const cmdCtx = activeCtxFactory.createCommandContext(
              msg,
              cmd,
              args,
              fromButton,
              new AbortController().signal
            );
            await executeStageHook({
              extension: activeExt,
              hook,
              ctx: cmdCtx,
              telegram,
              sendDefault,
              defaultReplyMarkup: replyMarkup,
            });
          },
    onUnknownCommand:
      extension?.stages?.unknownCommand === undefined ||
      ctxFactory === undefined
        ? undefined
        : async (cmd: string, args: string) => {
            const activeExt = extension;
            const activeCtxFactory = ctxFactory;
            const hook = activeExt?.stages?.unknownCommand;
            if (activeCtxFactory === undefined || hook === undefined) {
              return;
            }
            const sendDefault = async (): Promise<void> => {
              await telegram.sendMessage({
                chatId: msg.chat.id,
                text: copy.messages.unknownCommandHtml(escapeHtml(cmd)),
                isPreformattedHtml: true,
                parseMode: "HTML",
              });
            };
            if (tasks !== undefined) {
              tasks.launch(msg.chat.id, "cancel-previous", async (signal) => {
                const cmdCtx = activeCtxFactory.createCommandContext(
                  msg,
                  cmd,
                  args,
                  false,
                  signal
                );
                await executeStageHook({
                  extension: activeExt,
                  hook,
                  ctx: cmdCtx,
                  telegram,
                  sendDefault,
                });
              });
              return;
            }
            const cmdCtx = activeCtxFactory.createCommandContext(
              msg,
              cmd,
              args,
              false,
              new AbortController().signal
            );
            await executeStageHook({
              extension: activeExt,
              hook,
              ctx: cmdCtx,
              telegram,
              sendDefault,
            });
          },
    onLeaveStage: async (
      sendDefault: () => Promise<void>,
      removedReceiver?: ReceiverRecord | null
    ) => {
      const activeExt = extension;
      const activeCtxFactory = ctxFactory;
      const hook = activeExt?.stages?.leave;
      if (hook === undefined || activeCtxFactory === undefined) {
        await sendDefault();
        return;
      }
      if (tasks !== undefined) {
        tasks.launch(msg.chat.id, "parallel", async (signal) => {
          const ctx = activeCtxFactory.createLeaveContext(
            msg.chat.id,
            msg.from ?? null,
            "self",
            undefined,
            signal,
            removedReceiver
          );
          await executeStageHook({
            extension: activeExt,
            hook,
            ctx,
            telegram,
            sendDefault,
            defaultReplyMarkup: { remove_keyboard: true },
          });
        });
        return;
      }
      const ctx = activeCtxFactory.createLeaveContext(
        msg.chat.id,
        msg.from ?? null,
        "self",
        undefined,
        new AbortController().signal,
        removedReceiver
      );
      await executeStageHook({
        extension: activeExt,
        hook,
        ctx,
        telegram,
        sendDefault,
        defaultReplyMarkup: { remove_keyboard: true },
      });
    },
    onRemovedByAdminStage: async (
      targetUserId: number,
      sendDefault: () => Promise<void>,
      removedReceiver?: ReceiverRecord | null
    ) => {
      await runRemovedByAdminStage(
        targetUserId,
        userId,
        sendDefault,
        removedReceiver
      );
    },
    markPromptCancelledOnTelegram: async (prompt: PromptRecord) => {
      await markPromptClosedOnTelegram(prompt, TG_PROMPT_FOOTERS.cancelled);
    },
    startAwaitingNewPassword,
    clearAwaitingNewPassword,
    consumeMatchingPasswordPrompt,
    stripStaleButtons,
    updateRegistrationPassword,
    tryDeletePasswordMessage,
  });

  const tryHandleExplicitPromptReply = async (
    msg: TelegramMessage,
    text: string,
    replyToId: number | null
  ): Promise<boolean> => {
    const isExplicitReplyToPendingPrompt =
      replyToId !== null &&
      repos.getPromptByTelegramMessageId(replyToId, msg.chat.id)?.status ===
        "pending";
    if (!isExplicitReplyToPendingPrompt) {
      return false;
    }
    if (isKnownOwnerCommand(text, extension)) {
      return false;
    }
    if (flows !== undefined && (await flows.tryHandleMessage(msg, text))) {
      return true;
    }
    const attachments = extractAttachments(msg);
    const { answeredPrompt } = correlateMessageToPrompt(msg, text);
    const record = repos.insertMessage({
      direction: "inbound",
      telegramMessageId: msg.message_id,
      chatId: msg.chat.id,
      replyToMessageId: replyToId,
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
        TG_PROMPT_FOOTERS.answered(escapeHtml(text))
      );
      return true;
    }
    return false;
  };

  const handleRegisteredPromptOrFallback = async (
    msg: TelegramMessage,
    text: string,
    replyToId: number | null
  ): Promise<void> => {
    const attachments = extractAttachments(msg);
    const { answeredPrompt, ambiguousCount } = correlateMessageToPrompt(
      msg,
      text
    );

    const record = repos.insertMessage({
      direction: "inbound",
      telegramMessageId: msg.message_id,
      chatId: msg.chat.id,
      replyToMessageId: replyToId,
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
        TG_PROMPT_FOOTERS.answered(escapeHtml(text))
      );
      return;
    }

    if (ambiguousCount > 1) {
      await telegram.sendMessage({
        chatId: msg.chat.id,
        text: copy.messages.ambiguousPromptsHtml(ambiguousCount),
        isPreformattedHtml: true,
        parseMode: "HTML",
      });
      return;
    }

    if (
      extension?.onMessage !== undefined &&
      tasks !== undefined &&
      ctxFactory !== undefined
    ) {
      const onMessageHandler = extension.onMessage;
      const activeCtxFactory = ctxFactory;
      const activeExtension = extension;
      tasks.launch(msg.chat.id, "parallel", async (signal) => {
        const ctx = activeCtxFactory.createMessageContext(msg, text, signal);
        await runWithMiddleware(activeExtension, ctx, async () => {
          await onMessageHandler(ctx);
        });
      });
    }
  };

  const tryHandleRegisteredCommandsAndFlows = async (
    msg: TelegramMessage,
    userId: number,
    text: string,
    isAdmin: boolean
  ): Promise<boolean> => {
    if (await tryHandleCustomMenuButton(msg, text)) {
      return true;
    }

    if (
      await tryHandleCustomSlashCommand(msg, text, {
        isRegistered: true,
        isAdmin,
      })
    ) {
      return true;
    }

    if (isKnownOwnerCommand(text, extension)) {
      tasks?.cancelCancellable(msg.chat.id);
      flows?.cancelChatWaiter(msg.chat.id);
      if (await handleOwnerCommand(text, buildCommandContext(msg, userId))) {
        return true;
      }
    }

    if (flows !== undefined && (await flows.tryHandleMessage(msg, text))) {
      return true;
    }

    if (
      parseSlashCommand(text) !== null &&
      (await handleOwnerCommand(text, buildCommandContext(msg, userId)))
    ) {
      return true;
    }

    return false;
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
    const isAdmin = isAdminUser(userId);
    const replyToId = msg.reply_to_message?.message_id ?? null;

    if (await tryHandleExplicitPromptReply(msg, text, replyToId)) {
      return;
    }

    if (await handlePendingAdminPasswordInput(msg, userId, text)) {
      return;
    }

    if (await tryHandleRegisteredCommandsAndFlows(msg, userId, text, isAdmin)) {
      return;
    }

    await handleRegisteredPromptOrFallback(msg, text, replyToId);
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
    notifyRemovedByAdmin,
    setExtension,
    getExtension,
    buildReplyKeyboardForChat,
  };
};
