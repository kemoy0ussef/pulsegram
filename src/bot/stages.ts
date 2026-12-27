import type { TelegramClient } from "../telegram/client.js";
import type { TelegramReplyMarkup } from "../telegram/types.js";
import { runWithMiddleware, sendBotMessage } from "./context.js";
import type {
  BotContext,
  BotExtension,
  StageHookConfig,
  StageMessageFn,
  StageMessageInput,
  StageMessageMode,
  StageMessageResult,
} from "./types.js";

interface NormalizedStageHook<TCtx> {
  readonly mode: StageMessageMode;
  readonly explicitMode: boolean;
  readonly message: StageMessageInput | StageMessageFn<TCtx> | undefined;
  readonly handler: ((ctx: TCtx) => unknown) | undefined;
}

const isStageMessageInput = (value: unknown): value is StageMessageInput => {
  if (typeof value === "string") {
    return true;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return "text" in value || "html" in value;
};

const normalizeStageHook = <TCtx>(
  hook: StageHookConfig<TCtx>
): NormalizedStageHook<TCtx> => {
  if (typeof hook === "function") {
    return {
      mode: "replace",
      explicitMode: false,
      message: hook,
      handler: undefined,
    };
  }
  if (isStageMessageInput(hook)) {
    return {
      mode: "replace",
      explicitMode: true,
      message: hook,
      handler: undefined,
    };
  }

  const explicitMode = hook.mode !== undefined;
  const mode: StageMessageMode =
    hook.mode ??
    (hook.handler !== undefined && hook.message === undefined
      ? "after"
      : "replace");

  return {
    mode,
    explicitMode,
    message: hook.message,
    handler: hook.handler,
  };
};

const isStageMessageArray = (
  value: StageMessageResult
): value is readonly StageMessageInput[] => Array.isArray(value);

const normalizeStageResult = (
  result: StageMessageResult | undefined
): readonly StageMessageInput[] => {
  if (result === null || result === undefined) {
    return [];
  }
  if (isStageMessageArray(result)) {
    return result;
  }
  return [result];
};

const resolveStageMessages = async <TCtx>(
  message: StageMessageInput | StageMessageFn<TCtx> | undefined,
  ctx: TCtx
): Promise<readonly StageMessageInput[]> => {
  if (message === undefined) {
    return [];
  }
  if (typeof message === "function") {
    const result = await message(ctx);
    return normalizeStageResult(result === undefined ? undefined : result);
  }
  return [message];
};

const sendCustomMessagesSequentially = async (
  telegram: TelegramClient,
  chatId: number,
  messages: readonly StageMessageInput[],
  fallbackReplyMarkup: TelegramReplyMarkup | undefined,
  index = 0
): Promise<void> => {
  const item = messages[index];
  if (item === undefined) {
    return;
  }
  const isLast = index === messages.length - 1;
  await sendBotMessage(
    telegram,
    chatId,
    item,
    isLast ? fallbackReplyMarkup : undefined
  );
  await sendCustomMessagesSequentially(
    telegram,
    chatId,
    messages,
    fallbackReplyMarkup,
    index + 1
  );
};

export interface ExecuteStageHookOptions<TCtx extends BotContext> {
  readonly extension: BotExtension | undefined;
  readonly hook: StageHookConfig<TCtx> | undefined;
  readonly ctx: TCtx;
  readonly telegram: TelegramClient;
  readonly sendDefault: () => Promise<void>;
  readonly defaultReplyMarkup?: TelegramReplyMarkup | undefined;
}

export const executeStageHook = async <TCtx extends BotContext>(
  options: ExecuteStageHookOptions<TCtx>
): Promise<void> => {
  const { extension, hook, ctx, telegram, sendDefault, defaultReplyMarkup } =
    options;

  if (hook === undefined) {
    await sendDefault();
    return;
  }

  const normalized = normalizeStageHook(hook);

  await runWithMiddleware(extension, ctx, async () => {
    if (normalized.mode === "before") {
      const messages = await resolveStageMessages(normalized.message, ctx);
      await sendCustomMessagesSequentially(
        telegram,
        ctx.chatId,
        messages,
        undefined
      );
      await sendDefault();
      if (normalized.handler !== undefined) {
        await normalized.handler(ctx);
      }
      return;
    }

    if (normalized.mode === "after") {
      await sendDefault();
      const messages = await resolveStageMessages(normalized.message, ctx);
      await sendCustomMessagesSequentially(
        telegram,
        ctx.chatId,
        messages,
        undefined
      );
      if (normalized.handler !== undefined) {
        await normalized.handler(ctx);
      }
      return;
    }

    // mode === "replace"
    const messages = await resolveStageMessages(normalized.message, ctx);
    if (messages.length > 0) {
      await sendCustomMessagesSequentially(
        telegram,
        ctx.chatId,
        messages,
        defaultReplyMarkup
      );
    } else if (!normalized.explicitMode && normalized.handler === undefined) {
      await sendDefault();
    }

    if (normalized.handler !== undefined) {
      await normalized.handler(ctx);
    }
  });
};
