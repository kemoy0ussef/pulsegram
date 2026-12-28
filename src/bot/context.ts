import type { Logger } from "../core/logger.js";
import type { ReceiverRecord, ReceiverTarget } from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type {
  BroadcastOptions,
  BroadcastResult,
  HubStatusResponse,
  MessageHandle,
  RemoveReceiverResponse,
  SdkFileInput,
  SendOptions,
} from "../sdk/types.js";
import type {
  TelegramClient,
  TelegramUploadInput,
} from "../telegram/client.js";
import { TelegramApiError } from "../telegram/errors.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramReplyMarkup,
  TelegramUser,
} from "../telegram/types.js";
import { buildCustomInlineKeyboard } from "./buttons.js";
import type { BotFlowManager } from "./flows.js";
import {
  buildCustomMainReplyKeyboard,
  buildUnregisteredReplyKeyboard,
} from "./keyboard.js";
import type {
  BotCallbackContext,
  BotCommandContext,
  BotContext,
  BotExtension,
  BotLeaveContext,
  BotMessageContext,
  BotMessagePayload,
  BotRegistrationContext,
  BotStartContext,
  BotUserState,
  BotVisibilityContext,
  StageMessageInput,
} from "./types.js";
import { validateMessagePayload } from "./validate.js";

const isMessageNotModifiedError = (error: unknown): boolean =>
  error instanceof TelegramApiError &&
  error.statusCode === 400 &&
  /message is not modified/iu.test(error.description);

export const createBotUserState = (
  repos: PulsegramRepositories,
  userId: number
): BotUserState => ({
  get: async (key: string): Promise<unknown> => {
    await Promise.resolve();
    return repos.getUserState(userId, key);
  },
  set: async (key: string, value: unknown): Promise<void> => {
    await Promise.resolve();
    repos.setUserState(userId, key, value);
  },
  delete: async (key: string): Promise<boolean> => {
    await Promise.resolve();
    return repos.deleteUserState(userId, key);
  },
  getAll: async (): Promise<Record<string, unknown>> => {
    await Promise.resolve();
    return repos.getAllUserState(userId);
  },
  clear: async (): Promise<number> => {
    await Promise.resolve();
    return repos.clearUserState(userId);
  },
});

const resolveMessagePayload = (
  input: StageMessageInput,
  fallbackReplyMarkup?: TelegramReplyMarkup
): {
  readonly text: string;
  readonly isPreformattedHtml: boolean;
  readonly parseMode: "HTML";
  readonly silent: boolean | undefined;
  readonly replyMarkup: TelegramReplyMarkup | undefined;
} => {
  validateMessagePayload(input);

  if (typeof input === "string") {
    return {
      text: input,
      isPreformattedHtml: false,
      parseMode: "HTML",
      silent: undefined,
      replyMarkup: fallbackReplyMarkup,
    };
  }

  let replyMarkup: TelegramReplyMarkup | undefined = fallbackReplyMarkup;
  if (input.inlineButtons !== undefined) {
    replyMarkup = buildCustomInlineKeyboard(input.inlineButtons);
  } else if (input.replyKeyboard !== undefined) {
    replyMarkup =
      "remove" in input.replyKeyboard
        ? { remove_keyboard: true }
        : input.replyKeyboard;
  }

  if (input.html !== undefined) {
    return {
      text: input.html,
      isPreformattedHtml: true,
      parseMode: "HTML",
      silent: input.silent,
      replyMarkup,
    };
  }

  return {
    text: input.text ?? "",
    isPreformattedHtml: false,
    parseMode: "HTML",
    silent: input.silent,
    replyMarkup,
  };
};

export const sendBotMessage = async (
  telegram: TelegramClient,
  chatId: number,
  input: StageMessageInput,
  fallbackReplyMarkup?: TelegramReplyMarkup
): Promise<number | null> => {
  const resolved = resolveMessagePayload(input, fallbackReplyMarkup);
  const sent = await telegram.sendMessage({
    chatId,
    text: resolved.text,
    parseMode: resolved.parseMode,
    isPreformattedHtml: resolved.isPreformattedHtml,
    disableNotification: resolved.silent,
    replyMarkup: resolved.replyMarkup,
  });
  return sent.at(-1)?.message_id ?? null;
};

export const editBotMessage = async (
  telegram: TelegramClient,
  chatId: number,
  messageId: number,
  input: StageMessageInput
): Promise<void> => {
  const resolved = resolveMessagePayload(input);
  const inlineMarkup =
    resolved.replyMarkup !== undefined &&
    "inline_keyboard" in resolved.replyMarkup
      ? resolved.replyMarkup
      : { inline_keyboard: [] };

  try {
    await telegram.editMessageText({
      chatId,
      messageId,
      text: resolved.text,
      parseMode: resolved.parseMode,
      isPreformattedHtml: resolved.isPreformattedHtml,
      replyMarkup: inlineMarkup,
    });
  } catch (error) {
    if (!isMessageNotModifiedError(error)) {
      throw error;
    }
  }
};

export const runWithMiddleware = async (
  extension: BotExtension | undefined,
  ctx: BotContext,
  terminal: () => Promise<void>
): Promise<void> => {
  const middleware = extension?.middleware ?? [];

  const dispatch = async (index: number): Promise<void> => {
    if (index >= middleware.length) {
      await terminal();
      return;
    }
    const fn = middleware[index];
    if (fn === undefined) {
      await terminal();
      return;
    }
    let called = false;
    await fn(ctx, async () => {
      if (called) {
        throw new Error("next() called multiple times");
      }
      called = true;
      await dispatch(index + 1);
    });
  };

  try {
    await dispatch(0);
  } catch (error) {
    ctx.logger.error("Bot extension handler error", {
      chatId: ctx.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (extension?.onError !== undefined) {
      try {
        await extension.onError(error, ctx);
      } catch (error_) {
        ctx.logger.error("Error inside bot extension onError handler", {
          chatId: ctx.chatId,
          error: error_ instanceof Error ? error_.message : String(error_),
        });
      }
    }
  }
};

export interface BotHubHelpers {
  readonly send: (text: string, options: SendOptions) => Promise<MessageHandle>;
  readonly broadcast: (
    text: string,
    options: BroadcastOptions
  ) => Promise<BroadcastResult>;
  readonly listReceivers: () => Promise<ReceiverRecord[]>;
  readonly removeReceiver: (
    target: ReceiverTarget
  ) => Promise<RemoveReceiverResponse>;
  readonly getStatus: () => Promise<HubStatusResponse>;
}

export interface BotContextFactoryDeps {
  readonly extension: BotExtension | undefined;
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly flows: BotFlowManager;
  readonly logger: Logger;
  readonly isAdminUser: (userId: number) => boolean;
  readonly hubHelpers: BotHubHelpers;
}

const toUploadInput = (file: SdkFileInput): TelegramUploadInput => {
  if (typeof file === "string") {
    return { path: file };
  }
  return file;
};

export interface BotContextFactory {
  readonly createVisibilityContext: (
    chatId: number,
    user: TelegramUser | null
  ) => BotVisibilityContext;
  readonly createStartContext: (
    msg: TelegramMessage,
    startPayload: string | undefined,
    signal: AbortSignal
  ) => BotStartContext;
  readonly createRegistrationContext: (
    msg: TelegramMessage,
    receiver: ReceiverRecord,
    signal: AbortSignal
  ) => BotRegistrationContext;
  readonly createCommandContext: (
    msg: TelegramMessage,
    command: string,
    args: string,
    fromButton: boolean,
    signal: AbortSignal
  ) => BotCommandContext;
  readonly createCallbackContext: (
    callbackQuery: TelegramCallbackQuery,
    actionId: string,
    payload: string | undefined,
    signal: AbortSignal
  ) => {
    readonly ctx: BotCallbackContext;
    readonly ensureAnswered: () => Promise<void>;
  };
  readonly createMessageContext: (
    msg: TelegramMessage,
    text: string,
    signal: AbortSignal
  ) => BotMessageContext;
  readonly createLeaveContext: (
    chatId: number,
    user: TelegramUser | null,
    reason: "self" | "admin",
    removedByAdminId: number | undefined,
    signal: AbortSignal,
    removedReceiver?: ReceiverRecord | null
  ) => BotLeaveContext;
}

export const createBotContextFactory = (
  deps: BotContextFactoryDeps
): BotContextFactory => {
  const { extension, repos, telegram, flows, logger, isAdminUser, hubHelpers } =
    deps;

  const createVisibilityContext = (
    chatId: number,
    user: TelegramUser | null
  ): BotVisibilityContext => {
    const receiver = repos.getReceiverById(chatId);
    const isRegistered = receiver !== null;
    return {
      chatId,
      user,
      receiver,
      isRegistered,
      isAdmin: isRegistered && isAdminUser(chatId),
      state: createBotUserState(repos, chatId),
    };
  };

  const createBaseContext = (
    chatId: number,
    user: TelegramUser | null,
    signal: AbortSignal,
    receiverOverride?: ReceiverRecord | null,
    baseOptions?: { readonly isRegistered?: boolean | undefined }
  ): BotContext => {
    const receiver =
      receiverOverride === undefined
        ? repos.getReceiverById(chatId)
        : receiverOverride;
    const isRegistered = baseOptions?.isRegistered ?? receiver !== null;
    const isAdmin = isRegistered && isAdminUser(chatId);
    const state = createBotUserState(repos, chatId);
    const locals: Record<string, unknown> = {};

    const refreshKeyboard = async (text?: string): Promise<number | null> => {
      const visCtx = createVisibilityContext(chatId, user);
      const markup = visCtx.isRegistered
        ? await buildCustomMainReplyKeyboard(extension, visCtx)
        : await buildUnregisteredReplyKeyboard(extension, visCtx);
      const sent = await telegram.sendMessage({
        chatId,
        text: text ?? "✓",
        parseMode: "HTML",
        replyMarkup: markup ?? { remove_keyboard: true },
      });
      return sent.at(-1)?.message_id ?? null;
    };

    return {
      chatId,
      user,
      receiver,
      isRegistered,
      isAdmin,
      signal,
      locals,
      state,
      logger,
      reply: async (input) => await sendBotMessage(telegram, chatId, input),
      replyHtml: async (html, options) => {
        const payload: BotMessagePayload = { ...options, html };
        return await sendBotMessage(telegram, chatId, payload);
      },
      replyFile: async (file, options) => {
        const upload = toUploadInput(file);
        const replyMarkup =
          options?.inlineButtons === undefined
            ? undefined
            : buildCustomInlineKeyboard(options.inlineButtons);
        const sent =
          options?.kind === "photo"
            ? await telegram.sendPhoto({
                chatId,
                file: upload,
                caption: options.caption,
                disableNotification: options.silent,
                replyToMessageId: options.replyToMessageId,
                replyMarkup,
              })
            : await telegram.sendDocument({
                chatId,
                file: upload,
                caption: options?.caption,
                disableNotification: options?.silent,
                replyToMessageId: options?.replyToMessageId,
                replyMarkup,
              });
        return sent.message_id;
      },
      editMessage: async (telegramMessageId, input) => {
        await editBotMessage(telegram, chatId, telegramMessageId, input);
      },
      deleteMessage: async (telegramMessageId) => {
        await telegram.deleteMessage(chatId, telegramMessageId);
      },
      refreshKeyboard,
      ask: async (question, options) =>
        await flows.ask(chatId, question, options, signal),
      send: hubHelpers.send,
      broadcast: hubHelpers.broadcast,
      listReceivers: hubHelpers.listReceivers,
      removeReceiver: hubHelpers.removeReceiver,
      getStatus: hubHelpers.getStatus,
    };
  };

  return {
    createVisibilityContext,
    createStartContext: (msg, startPayload, signal) => ({
      ...createBaseContext(msg.chat.id, msg.from ?? null, signal),
      message: msg,
      startPayload,
    }),
    createRegistrationContext: (msg, receiver, signal) => ({
      ...createBaseContext(msg.chat.id, msg.from ?? null, signal, receiver),
      message: msg,
      receiver,
    }),
    createCommandContext: (msg, command, args, fromButton, signal) => ({
      ...createBaseContext(msg.chat.id, msg.from ?? null, signal),
      message: msg,
      command,
      args,
      fromButton,
    }),
    createCallbackContext: (callbackQuery, actionId, payload, signal) => {
      const chatId = callbackQuery.from.id;
      const base = createBaseContext(chatId, callbackQuery.from, signal);
      let answered = false;

      const answer = async (
        toast?: string,
        options?: { readonly showAlert?: boolean | undefined }
      ): Promise<void> => {
        if (answered) {
          return;
        }
        answered = true;
        await telegram.answerCallbackQuery({
          callbackQueryId: callbackQuery.id,
          text: toast,
          showAlert: options?.showAlert,
        });
      };

      const ensureAnswered = async (): Promise<void> => {
        if (answered) {
          return;
        }
        answered = true;
        try {
          await telegram.answerCallbackQuery({
            callbackQueryId: callbackQuery.id,
          });
        } catch (error) {
          logger.debug("Ignored error in callback ensureAnswered", {
            callbackQueryId: callbackQuery.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      const ctx: BotCallbackContext = {
        ...base,
        callbackQuery,
        actionId,
        payload,
        answer,
        edit: async (input) => {
          if (callbackQuery.message === undefined) {
            await sendBotMessage(telegram, chatId, input);
            return;
          }
          await editBotMessage(
            telegram,
            callbackQuery.message.chat.id,
            callbackQuery.message.message_id,
            input
          );
        },
        clearButtons: async () => {
          if (callbackQuery.message === undefined) {
            return;
          }
          try {
            await telegram.editMessageReplyMarkup({
              chatId: callbackQuery.message.chat.id,
              messageId: callbackQuery.message.message_id,
              replyMarkup: { inline_keyboard: [] },
            });
          } catch (error) {
            if (!isMessageNotModifiedError(error)) {
              throw error;
            }
          }
        },
        deleteSourceMessage: async () => {
          if (callbackQuery.message === undefined) {
            return;
          }
          await telegram.deleteMessage(
            callbackQuery.message.chat.id,
            callbackQuery.message.message_id
          );
        },
      };

      return { ctx, ensureAnswered };
    },
    createMessageContext: (msg, text, signal) => ({
      ...createBaseContext(msg.chat.id, msg.from ?? null, signal),
      message: msg,
      text,
    }),
    createLeaveContext: (
      chatId,
      user,
      reason,
      removedByAdminId,
      signal,
      removedReceiver
    ) => ({
      ...createBaseContext(chatId, user, signal, removedReceiver ?? null, {
        isRegistered: false,
      }),
      reason,
      removedByAdminId,
    }),
  };
};
