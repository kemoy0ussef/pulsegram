import { once } from "node:events";

import { escapeHtml } from "../core/format.js";
import type { Logger } from "../core/logger.js";
import { matchesReply } from "../core/matchers.js";
import type { AskResult, PromptButton, PromptRecord } from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type { HubEventBus } from "../hub/events.js";
import { TG_PROMPT_FOOTERS } from "../hub/messages.js";
import type { ButtonInput } from "../sdk/types.js";
import {
  buildInlineKeyboard,
  decodeCallbackData,
} from "../telegram/callback.js";
import type { TelegramClient } from "../telegram/client.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
} from "../telegram/types.js";
import { resolveBotCopy } from "./copy.js";
import type { ResolvedBotCopy } from "./copy.js";
import type { BotAskOptions } from "./types.js";

const DEFAULT_ASK_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REPROMPTS = 2;
const MIN_REPROMPT_REMAINING_MS = 500;

interface ActiveFlowWaiter {
  readonly chatId: number;
  readonly promptId: string;
  readonly shortId: string;
  readonly telegramMessageId: number | null;
  readonly allowUnreplied: boolean;
  readonly resolve: (prompt: PromptRecord) => void;
  readonly cancel: () => void;
}

export interface BotFlowManagerOptions {
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly events: HubEventBus;
  readonly logger: Logger;
  readonly copy?: ResolvedBotCopy | undefined;
  readonly getCopy?: (() => ResolvedBotCopy) | undefined;
  readonly markPromptClosedOnTelegram: (
    prompt: PromptRecord,
    footerLine: string
  ) => Promise<void>;
}

export interface BotFlowManager {
  readonly ask: (
    chatId: number,
    question: string,
    options?: BotAskOptions,
    taskSignal?: AbortSignal
  ) => Promise<AskResult>;
  readonly tryHandleCallback: (
    callbackQuery: TelegramCallbackQuery
  ) => Promise<boolean>;
  readonly tryHandleMessage: (
    msg: TelegramMessage,
    text: string
  ) => Promise<boolean>;
  readonly hasActiveWaiter: (chatId: number) => boolean;
  readonly cancelChatWaiter: (chatId: number) => void;
  readonly updateCopy: (nextCopy: ResolvedBotCopy) => void;
}

const normalizeButtons = (
  buttons: readonly ButtonInput[] | undefined
): readonly PromptButton[] | undefined => {
  if (buttons === undefined || buttons.length === 0) {
    return undefined;
  }
  return buttons.map((btn) =>
    typeof btn === "string" ? { label: btn, value: btn } : btn
  );
};

const toAskResult = (prompt: PromptRecord, matched: boolean): AskResult => ({
  status: prompt.status,
  promptId: prompt.id,
  telegramMessageId: prompt.telegramMessageId,
  matched,
  text: prompt.answerText,
  value: prompt.answerValue,
  source: prompt.answerSource,
  answerMessageId: prompt.answerMessageId,
  answeredAt: prompt.answeredAt,
});

const createImmediateCancelledResult = (): AskResult => ({
  status: "cancelled",
  promptId: "",
  telegramMessageId: null,
  matched: false,
  text: null,
  value: null,
  source: null,
  answerMessageId: null,
  answeredAt: null,
});

const combineAbortSignals = (
  signalA: AbortSignal | undefined,
  signalB: AbortSignal | undefined
): { readonly signal: AbortSignal; readonly cleanup: () => void } => {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  const onAbort = (): void => {
    controller.abort();
  };

  const bind = (sig: AbortSignal | undefined): void => {
    if (sig === undefined) {
      return;
    }
    if (sig.aborted) {
      controller.abort();
      return;
    }
    sig.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => {
      sig.removeEventListener("abort", onAbort);
    });
  };

  bind(signalA);
  bind(signalB);

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) {
        fn();
      }
    },
  };
};

export const createFlowManager = (
  deps: BotFlowManagerOptions
): BotFlowManager => {
  const { repos, telegram, events, logger, markPromptClosedOnTelegram } = deps;
  let currentCopy = deps.copy ?? resolveBotCopy();
  const getActiveCopy = (): ResolvedBotCopy => deps.getCopy?.() ?? currentCopy;
  const updateCopy = (nextCopy: ResolvedBotCopy): void => {
    currentCopy = nextCopy;
  };
  const waitersByChat = new Map<number, ActiveFlowWaiter>();

  const safeMarkClosed = async (
    prompt: PromptRecord,
    footerLine: string
  ): Promise<void> => {
    try {
      await markPromptClosedOnTelegram(prompt, footerLine);
    } catch (error) {
      logger.debug("Ignored error marking flow prompt closed on Telegram", {
        promptId: prompt.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const cancelPromptInDbAndTelegram = async (
    prompt: PromptRecord,
    footerLine: string
  ): Promise<PromptRecord> => {
    const cancelled = repos.cancelPromptIfPending(prompt.id, {
      chatId: prompt.chatId,
    });
    const finalRecord = cancelled ?? repos.getPromptById(prompt.id) ?? prompt;
    if (cancelled !== null) {
      events.emit("prompt.updated", cancelled);
      await safeMarkClosed(cancelled, footerLine);
    }
    return finalRecord;
  };

  const expirePromptInDbAndTelegram = async (
    prompt: PromptRecord
  ): Promise<PromptRecord> => {
    const expired = repos.expirePromptIfPending(prompt.id, {
      chatId: prompt.chatId,
    });
    if (expired !== null) {
      events.emit("prompt.updated", expired);
      await safeMarkClosed(expired, TG_PROMPT_FOOTERS.expiredWithIcon);
      return expired;
    }
    return repos.getPromptById(prompt.id) ?? prompt;
  };

  const waitForSingleAttempt = async (
    chatId: number,
    prompt: PromptRecord,
    remainingMs: number,
    signal: AbortSignal
  ): Promise<
    | { readonly kind: "settled"; readonly prompt: PromptRecord }
    | { readonly kind: "timed_out" }
    | { readonly kind: "cancelled" }
  > => {
    if (signal.aborted) {
      return { kind: "cancelled" };
    }

    const target = new EventTarget();
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome:
      | { readonly kind: "settled"; readonly prompt: PromptRecord }
      | { readonly kind: "timed_out" }
      | { readonly kind: "cancelled" } = { kind: "cancelled" };

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      unsubscribe();
      signal.removeEventListener("abort", onAbort);
      const currentWaiter = waitersByChat.get(chatId);
      if (currentWaiter?.promptId === prompt.id) {
        waitersByChat.delete(chatId);
      }
    };

    const finish = (
      nextOutcome:
        | { readonly kind: "settled"; readonly prompt: PromptRecord }
        | { readonly kind: "timed_out" }
        | { readonly kind: "cancelled" }
    ): void => {
      if (finished) {
        return;
      }
      finished = true;
      outcome = nextOutcome;
      cleanup();
      target.dispatchEvent(new Event("done"));
    };

    const onAbort = (): void => {
      finish({ kind: "cancelled" });
    };

    const unsubscribe = events.on("prompt.updated", (updated) => {
      if (updated.id === prompt.id && updated.status !== "pending") {
        finish({ kind: "settled", prompt: updated });
      }
    });

    const waiter: ActiveFlowWaiter = {
      chatId,
      promptId: prompt.id,
      shortId: prompt.shortId,
      telegramMessageId: prompt.telegramMessageId,
      allowUnreplied: prompt.allowUnreplied,
      resolve: (answered) => {
        finish({ kind: "settled", prompt: answered });
      },
      cancel: () => {
        finish({ kind: "cancelled" });
      },
    };

    const previousWaiter = waitersByChat.get(chatId);
    if (previousWaiter !== undefined) {
      previousWaiter.cancel();
    }
    waitersByChat.set(chatId, waiter);

    signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(
      () => {
        finish({ kind: "timed_out" });
      },
      Math.max(1, remainingMs)
    );
    timer.unref();

    await once(target, "done");
    return outcome;
  };

  const runAttempt = async (params: {
    readonly chatId: number;
    readonly text: string;
    readonly normalizedButtons: readonly PromptButton[] | undefined;
    readonly allowUnreplied: boolean;
    readonly editOnClose: boolean;
    readonly options: BotAskOptions | undefined;
    readonly remainingMs: number;
    readonly signal: AbortSignal;
  }): Promise<AskResult> => {
    const {
      chatId,
      text,
      normalizedButtons,
      allowUnreplied,
      editOnClose,
      options,
      remainingMs,
      signal,
    } = params;

    const ttlMs = options?.ttlMs ?? remainingMs;
    const prompt = repos.createPrompt({
      chatId,
      text,
      source: options?.source ?? null,
      options: normalizedButtons ?? null,
      allowUnreplied,
      correlationId: options?.correlationId ?? null,
      expiresAt: Date.now() + ttlMs,
      editOnClose,
    });

    const replyMarkup =
      normalizedButtons !== undefined && normalizedButtons.length > 0
        ? buildInlineKeyboard(prompt.shortId, normalizedButtons)
        : undefined;

    let tgMessageId: number | null;
    try {
      const sent = await telegram.sendMessage({
        chatId,
        text,
        parseMode: "HTML",
        disableNotification: options?.silent,
        replyMarkup,
      });
      tgMessageId = sent.at(-1)?.message_id ?? null;
    } catch (error) {
      repos.deletePrompt(prompt.id);
      throw error;
    }

    if (tgMessageId !== null) {
      repos.setPromptTelegramMessageId(prompt.id, tgMessageId);
    }
    const activePrompt: PromptRecord = {
      ...prompt,
      telegramMessageId: tgMessageId,
    };

    const outcome = await waitForSingleAttempt(
      chatId,
      activePrompt,
      remainingMs,
      signal
    );

    if (outcome.kind === "cancelled") {
      const cancelled = await cancelPromptInDbAndTelegram(
        activePrompt,
        TG_PROMPT_FOOTERS.cancelled
      );
      return toAskResult({ ...cancelled, status: "cancelled" }, false);
    }

    if (outcome.kind === "timed_out") {
      const expired = await expirePromptInDbAndTelegram(activePrompt);
      return toAskResult({ ...expired, status: "timed_out" }, false);
    }

    return toAskResult(outcome.prompt, outcome.prompt.status === "answered");
  };

  const ask = async (
    chatId: number,
    question: string,
    options?: BotAskOptions,
    taskSignal?: AbortSignal
  ): Promise<AskResult> => {
    const { signal, cleanup } = combineAbortSignals(
      taskSignal,
      options?.signal
    );
    if (signal.aborted) {
      cleanup();
      return createImmediateCancelledResult();
    }

    const timeoutMs = options?.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;
    const deadlineMs = Date.now() + timeoutMs;
    const normalizedButtons = normalizeButtons(options?.buttons);
    const onMismatch =
      options?.onMismatch ??
      (options?.validate === undefined ? "resolve" : "reprompt");
    const maxReprompts = options?.maxReprompts ?? DEFAULT_MAX_REPROMPTS;
    const allowUnreplied = options?.allowUnreplied ?? true;
    const editOnClose = options?.editOnClose ?? true;

    const executeStep = async (
      attempt: number,
      currentQuestion: string
    ): Promise<AskResult> => {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return {
          status: "timed_out",
          promptId: "",
          telegramMessageId: null,
          matched: false,
          text: null,
          value: null,
          source: null,
          answerMessageId: null,
          answeredAt: null,
        };
      }

      const result = await runAttempt({
        chatId,
        text: currentQuestion,
        normalizedButtons,
        allowUnreplied,
        editOnClose,
        options,
        remainingMs,
        signal,
      });

      if (result.status !== "answered") {
        return result;
      }

      let matched = matchesReply(result.text, options?.match, {
        value: result.value,
        caseSensitive: options?.caseSensitive,
      });
      let validationMessage: string | undefined;

      if (matched && options?.validate !== undefined) {
        const validation = await options.validate(result);
        if (validation !== true) {
          matched = false;
          validationMessage = validation;
        }
      }

      if (
        matched ||
        onMismatch === "resolve" ||
        attempt >= maxReprompts ||
        deadlineMs - Date.now() <= MIN_REPROMPT_REMAINING_MS ||
        signal.aborted
      ) {
        return { ...result, matched };
      }

      const nextQuestion =
        validationMessage ?? options?.repromptMessage ?? question;
      return await executeStep(attempt + 1, nextQuestion);
    };

    try {
      return await executeStep(0, question);
    } finally {
      cleanup();
    }
  };

  const tryHandleCallback = async (
    callbackQuery: TelegramCallbackQuery
  ): Promise<boolean> => {
    const waiter = waitersByChat.get(callbackQuery.from.id);
    if (waiter === undefined || callbackQuery.data === undefined) {
      return false;
    }

    const parsed = decodeCallbackData(callbackQuery.data);
    if (parsed === null || parsed.shortId !== waiter.shortId) {
      return false;
    }

    const prompt = repos.getPromptById(waiter.promptId);
    const chosenButton = prompt?.options?.[parsed.index];
    if (
      prompt === null ||
      chosenButton === undefined ||
      prompt.chatId !== callbackQuery.from.id
    ) {
      return false;
    }

    const answered = repos.answerPromptIfPending(prompt.id, {
      answerText: chosenButton.label,
      answerValue: chosenButton.value,
      answerSource: "button",
      answerMessageId: callbackQuery.message?.message_id ?? null,
    });
    if (answered === null) {
      return false;
    }

    await telegram.answerCallbackQuery({
      callbackQueryId: callbackQuery.id,
      text: getActiveCopy().toasts.selectedOption(chosenButton.label),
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

    await safeMarkClosed(
      answered,
      TG_PROMPT_FOOTERS.selected(escapeHtml(chosenButton.label))
    );

    waiter.resolve(answered);
    return true;
  };

  const tryHandleMessage = async (
    msg: TelegramMessage,
    text: string
  ): Promise<boolean> => {
    const waiter = waitersByChat.get(msg.chat.id);
    if (waiter === undefined) {
      return false;
    }

    const isExplicitReply =
      waiter.telegramMessageId !== null &&
      msg.reply_to_message?.message_id === waiter.telegramMessageId;
    const isUnrepliedMatch = waiter.allowUnreplied && text.trim().length > 0;
    if (!isExplicitReply && !isUnrepliedMatch) {
      return false;
    }

    const answered = repos.answerPromptIfPending(waiter.promptId, {
      answerText: text,
      answerValue: text,
      answerSource: isExplicitReply ? "reply" : "unreplied",
      answerMessageId: msg.message_id,
    });
    if (answered === null) {
      return false;
    }

    const inbound = repos.insertMessage({
      direction: "inbound",
      telegramMessageId: msg.message_id,
      chatId: msg.chat.id,
      replyToMessageId: msg.reply_to_message?.message_id ?? null,
      text: text.length > 0 ? text : null,
      promptId: answered.id,
    });
    events.emit("message.received", inbound);
    events.emit("prompt.updated", answered);

    await safeMarkClosed(
      answered,
      TG_PROMPT_FOOTERS.answered(escapeHtml(text))
    );

    waiter.resolve(answered);
    return true;
  };

  const hasActiveWaiter = (chatId: number): boolean =>
    waitersByChat.has(chatId);

  const cancelChatWaiter = (chatId: number): void => {
    const waiter = waitersByChat.get(chatId);
    if (waiter !== undefined) {
      waiter.cancel();
    }
  };

  return {
    ask,
    tryHandleCallback,
    tryHandleMessage,
    hasActiveWaiter,
    cancelChatWaiter,
    updateCopy,
  };
};
