import { existsSync } from "node:fs";
import path from "node:path";

import { buildCustomInlineKeyboard } from "../bot/buttons.js";
import type { InlineButtonSpec } from "../bot/buttons.js";
import { connectRemoteBot } from "../bot/remote-client.js";
import { resolveConfig } from "../core/config.js";
import {
  createAuthError,
  createConfigError,
  createHubUnavailableError,
  createValidationError,
  PulsegramError,
} from "../core/errors.js";
import { formatAlertHtmlChunks, formatAlertPlainText } from "../core/format.js";
import { createLogger } from "../core/logger.js";
import { matchesReply } from "../core/matchers.js";
import type {
  AskResult,
  PromptButton,
  PromptRecord,
  ReceiverRecord,
  ReceiverTarget,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import { getDatabasePath, openPulsegramDatabase } from "../db/database.js";
import { createRepositories } from "../db/repositories.js";
import {
  ensureDaemonRunning,
  LOCAL_HUB_HEALTH_TIMEOUT_MS,
  probeHubHealthWithReason,
} from "../hub/lifecycle.js";
import { TelegramClient } from "../telegram/client.js";
import type { TelegramUploadInput } from "../telegram/client.js";
import { createMessageHandle } from "./handle.js";
import type { MessageHandleActions } from "./handle.js";
import { createHubHttpClient } from "./hub-client.js";
import type {
  BroadcastItemResult,
  BroadcastResult,
  ButtonInput,
  PulsegramClient,
  PulsegramClientConfig,
  SdkFileInput,
  SendOptions,
  WaitOptions,
} from "./types.js";

const DEFAULT_ASK_TIMEOUT_MS = 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REPROMPTS = 2;
const DEFAULT_REPROMPT_PREFIX =
  "That reply didn't match the expected format. Please try again:";
const MIN_REPROMPT_BUDGET_MS = 500;

const resolveDefaultCliEntryPath = (): string => {
  const currentDir = import.meta.dirname;
  const distSibling = path.resolve(currentDir, "cli.mjs");
  if (existsSync(distSibling)) {
    return distSibling;
  }
  const distFromSrc = path.resolve(currentDir, "../../dist/cli.mjs");
  if (existsSync(distFromSrc)) {
    return distFromSrc;
  }
  return distSibling;
};

const normalizeButtons = (
  buttons: readonly ButtonInput[] | undefined
): PromptButton[] | undefined => {
  if (buttons === undefined || buttons.length === 0) {
    return undefined;
  }
  return buttons.map((btn) =>
    typeof btn === "string" ? { label: btn, value: btn } : btn
  );
};

const assertMutuallyExclusiveButtons = (
  buttons: readonly PromptButton[] | undefined,
  inlineButtons: readonly (readonly InlineButtonSpec[])[] | undefined
): void => {
  if (
    buttons !== undefined &&
    buttons.length > 0 &&
    inlineButtons !== undefined
  ) {
    throw createValidationError(
      'Cannot specify both "buttons" and "inlineButtons".'
    );
  }
};

const toTelegramUploadInput = (file: SdkFileInput): TelegramUploadInput => {
  if (typeof file === "string") {
    return { path: file };
  }
  return file;
};

const isHubUnavailableError = (error: unknown): boolean =>
  error instanceof PulsegramError && error.code === "HUB_UNAVAILABLE";

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

const withLocalRepos = <T>(
  config: ResolvedPulsegramConfig,
  fn: (repos: ReturnType<typeof createRepositories>) => T
): T => {
  if (!config.isLocalHub) {
    throw createAuthError(
      "Direct mode cannot verify registered receivers against a remote hub. Use hub mode."
    );
  }
  const dbPath = getDatabasePath(config.dataDir);
  if (!existsSync(dbPath)) {
    throw createAuthError(
      "No registered receivers database found. Start the hub daemon and register users via /start first."
    );
  }
  const database = openPulsegramDatabase(config.dataDir, {
    checkpointOnClose: false,
  });
  try {
    return fn(createRepositories(database));
  } finally {
    database.close();
  }
};

const resolveLocalSingleReceiver = (
  config: ResolvedPulsegramConfig,
  target: ReceiverTarget
): ReceiverRecord =>
  withLocalRepos(config, (repos) => {
    const receiver = repos.resolveReceiver(target);
    if (receiver === null) {
      throw createAuthError(
        `Recipient "${String(target)}" is not registered. Ask them to send /start and the registration password to the bot first.`
      );
    }
    return receiver;
  });

const resolveLocalTargetReceivers = (
  config: ResolvedPulsegramConfig,
  to: readonly ReceiverTarget[] | undefined,
  all: boolean | undefined
): ReceiverRecord[] =>
  withLocalRepos(config, (repos) => {
    if (all === true) {
      const list = repos.listReceivers();
      if (list.length === 0) {
        throw createValidationError(
          "No registered receivers. Ask users to send /start and the registration password to the bot first."
        );
      }
      return list;
    }
    if (to === undefined || to.length === 0) {
      throw createValidationError(
        'Specify either "to" (user ID / @username) or "all: true".'
      );
    }
    const seen = new Set<number>();
    const resolved: ReceiverRecord[] = [];
    for (const target of to) {
      const receiver = repos.resolveReceiver(target);
      if (receiver === null) {
        throw createAuthError(
          `Recipient "${String(target)}" is not registered. Ask them to send /start and the registration password to the bot first.`
        );
      }
      if (!seen.has(receiver.userId)) {
        seen.add(receiver.userId);
        resolved.push(receiver);
      }
    }
    return resolved;
  });

const promptRecordToAskResult = (
  prompt: PromptRecord,
  options: {
    readonly match?: WaitOptions["match"];
    readonly caseSensitive?: boolean | undefined;
    readonly timedOutWait?: boolean | undefined;
  }
): AskResult => {
  if (prompt.status === "pending" && options.timedOutWait === true) {
    return {
      status: "timed_out",
      promptId: prompt.id,
      telegramMessageId: prompt.telegramMessageId,
      matched: false,
      text: null,
      value: null,
      source: null,
      answerMessageId: null,
      answeredAt: null,
    };
  }

  if (prompt.status !== "answered") {
    return {
      status: prompt.status,
      promptId: prompt.id,
      telegramMessageId: prompt.telegramMessageId,
      matched: false,
      text: null,
      value: null,
      source: null,
      answerMessageId: null,
      answeredAt: null,
    };
  }

  const matched = matchesReply(prompt.answerText, options.match, {
    value: prompt.answerValue,
    caseSensitive: options.caseSensitive,
  });

  return {
    status: "answered",
    promptId: prompt.id,
    telegramMessageId: prompt.telegramMessageId,
    matched,
    text: prompt.answerText,
    value: prompt.answerValue,
    source: prompt.answerSource,
    answerMessageId: prompt.answerMessageId,
    answeredAt: prompt.answeredAt,
  };
};

const sendDirectTextChunks = async (
  telegram: TelegramClient,
  chatId: number,
  text: string,
  options: Omit<SendOptions, "to">
): Promise<number | null> => {
  const replyMarkup =
    options.inlineButtons === undefined
      ? undefined
      : buildCustomInlineKeyboard(options.inlineButtons);
  const hasAlertFormatting =
    options.level !== undefined ||
    options.title !== undefined ||
    options.source !== undefined ||
    options.fields !== undefined;

  if (hasAlertFormatting) {
    const alertInput = {
      text,
      level: options.level,
      title: options.title,
      source: options.source,
      fields: options.fields,
    };
    const chunks = formatAlertHtmlChunks(alertInput);
    if (options.oversizeMode === "document" && chunks.length > 1) {
      const plainText = formatAlertPlainText(alertInput);
      const docMsg = await telegram.sendDocument({
        chatId,
        file: {
          buffer: Buffer.from(plainText, "utf-8"),
          filename: options.oversizeFilename ?? "message.txt",
          mimeType: "text/plain; charset=utf-8",
        },
        caption: "Message exceeded 4,096 characters; attached as document.",
        parseMode: null,
        disableNotification: options.silent,
        replyToMessageId: options.replyToMessageId,
        replyMarkup,
      });
      return docMsg.message_id;
    }

    const sendChunk = async (
      idx: number,
      lastId: number | null
    ): Promise<number | null> => {
      const chunk = chunks[idx];
      if (chunk === undefined) {
        return lastId;
      }
      const isLast = idx === chunks.length - 1;
      const batch = await telegram.sendMessage({
        chatId,
        text: chunk,
        isPreformattedHtml: true,
        parseMode: "HTML",
        disableNotification: options.silent,
        replyToMessageId: idx === 0 ? options.replyToMessageId : undefined,
        replyMarkup: isLast ? replyMarkup : undefined,
      });
      const nextId = batch.at(-1)?.message_id ?? lastId;
      return await sendChunk(idx + 1, nextId);
    };
    return await sendChunk(0, null);
  }

  const sent = await telegram.sendMessage({
    chatId,
    text,
    parseMode: "HTML",
    disableNotification: options.silent,
    replyToMessageId: options.replyToMessageId,
    replyMarkup,
    oversizeMode: options.oversizeMode,
    oversizeFilename: options.oversizeFilename,
  });
  return sent.at(-1)?.message_id ?? null;
};

const summarizeDirectBroadcast = (results: readonly BroadcastItemResult[]) => {
  let deliveredCount = 0;
  let failedCount = 0;
  for (const r of results) {
    if (r.error === undefined) {
      deliveredCount += 1;
    } else {
      failedCount += 1;
    }
  }
  return {
    results,
    total: results.length,
    deliveredCount,
    mutedCount: 0,
    suppressedCount: 0,
    failedCount,
    deliveredVia: "direct" as const,
  };
};

const runBroadcastSequentially = async (
  receivers: readonly ReceiverRecord[],
  deliver: (receiver: ReceiverRecord) => Promise<number | null>
): Promise<BroadcastItemResult[]> => {
  const step = async (
    idx: number,
    acc: BroadcastItemResult[]
  ): Promise<BroadcastItemResult[]> => {
    const receiver = receivers[idx];
    if (receiver === undefined) {
      return acc;
    }
    try {
      const tgId = await deliver(receiver);
      acc.push({
        chatId: receiver.userId,
        messageId: null,
        telegramMessageId: tgId,
        promptId: null,
        shortId: null,
        suppressed: false,
        suppressedCount: 0,
        muted: false,
      });
    } catch (error) {
      acc.push({
        chatId: receiver.userId,
        messageId: null,
        telegramMessageId: null,
        promptId: null,
        shortId: null,
        suppressed: false,
        suppressedCount: 0,
        muted: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return await step(idx + 1, acc);
  };
  return await step(0, []);
};

export const createClient = (
  clientConfig: PulsegramClientConfig = {}
): PulsegramClient => {
  const mode = clientConfig.mode ?? "auto";
  const needsTelegramClient =
    mode === "direct" ||
    (mode === "auto" && (clientConfig.fallbackToDirect ?? true));
  const config = resolveConfig(clientConfig, {
    requireAuth: needsTelegramClient,
  });
  const autoSpawnDaemon =
    clientConfig.autoSpawnDaemon ?? (config.isLocalHub && mode === "auto");
  const fallbackToDirect = clientConfig.fallbackToDirect ?? mode === "auto";
  const cliEntryPath =
    clientConfig.cliEntryPath ?? resolveDefaultCliEntryPath();
  const { defaultSource } = clientConfig;

  const initialSecrets: string[] = [];
  if (config.botToken.length > 0) {
    initialSecrets.push(config.botToken);
  }
  if (config.hubSecret !== undefined && config.hubSecret.length > 0) {
    initialSecrets.push(config.hubSecret);
  }
  if (
    config.registrationPassword !== undefined &&
    config.registrationPassword.length > 0
  ) {
    initialSecrets.push(config.registrationPassword);
  }
  const logger =
    clientConfig.logger ??
    createLogger({ scope: "pulsegram", secrets: initialSecrets });

  const hub = createHubHttpClient(config);
  let telegramClient: TelegramClient | null = null;
  const getTelegramClient = (): TelegramClient => {
    if (telegramClient !== null) {
      return telegramClient;
    }
    if (config.botToken.length === 0) {
      throw createConfigError(
        "Missing Telegram bot token. Set PULSEGRAM_BOT_TOKEN, pass botToken, or run `pulsegram init`."
      );
    }
    telegramClient = new TelegramClient({
      botToken: config.botToken,
      apiBaseUrl: config.apiBaseUrl,
    });
    return telegramClient;
  };

  const ensureHubReady = async (operationName: string): Promise<void> => {
    if (mode === "direct") {
      throw createHubUnavailableError(
        `${operationName} requires the pulsegram hub daemon and cannot run in direct mode.`
      );
    }

    // Remote hubs cannot be auto-spawned; skip the /v1/health pre-probe so
    // every call saves a round-trip and surfaces the real request failure cause.
    if (!config.isLocalHub) {
      return;
    }

    const probe = await probeHubHealthWithReason(
      config.hubUrl,
      LOCAL_HUB_HEALTH_TIMEOUT_MS
    );
    if (probe.ok) {
      return;
    }

    if (autoSpawnDaemon) {
      await ensureDaemonRunning(config, { cliEntryPath });
      return;
    }

    throw createHubUnavailableError(
      `Pulsegram hub daemon at ${config.hubUrl} is unreachable (${probe.detail}).`,
      probe.cause === undefined ? undefined : { cause: probe.cause }
    );
  };

  const withDirectFallback = async <T>(
    operationName: string,
    hubAction: () => Promise<T>,
    directAction: () => Promise<T>
  ): Promise<T> => {
    if (mode === "direct") {
      return await directAction();
    }

    try {
      await ensureHubReady(operationName);
      return await hubAction();
    } catch (error) {
      if (fallbackToDirect && isHubUnavailableError(error)) {
        logger.warn(
          `Hub unreachable for ${operationName}; falling back to direct Telegram delivery`,
          { hubUrl: config.hubUrl }
        );
        return await directAction();
      }
      throw error;
    }
  };

  const editMessage: PulsegramClient["editMessage"] = async (
    telegramMessageId,
    text,
    options
  ) => {
    await withDirectFallback(
      "editMessage",
      async () => {
        await hub.editMessage(telegramMessageId, text, options);
      },
      async () => {
        const receiver = resolveLocalSingleReceiver(config, options.to);
        const replyMarkup =
          options.inlineButtons === undefined
            ? undefined
            : buildCustomInlineKeyboard(options.inlineButtons);
        await getTelegramClient().editMessageText({
          chatId: receiver.userId,
          messageId: telegramMessageId,
          text,
          parseMode: options.parseMode,
          replyMarkup,
        });
      }
    );
  };

  const deleteMessage: PulsegramClient["deleteMessage"] = async (
    telegramMessageId,
    options
  ) => {
    await withDirectFallback(
      "deleteMessage",
      async () => {
        await hub.deleteMessage(telegramMessageId, options);
      },
      async () => {
        const receiver = resolveLocalSingleReceiver(config, options.to);
        await getTelegramClient().deleteMessage(
          receiver.userId,
          telegramMessageId
        );
      }
    );
  };

  const getReplies: PulsegramClient["getReplies"] = async (
    telegramMessageId,
    options
  ) => {
    await ensureHubReady("getReplies");
    return await hub.getReplies(telegramMessageId, options);
  };

  const waitForReply: PulsegramClient["waitForReply"] = async (
    target,
    options = {}
  ) => {
    await ensureHubReady("waitForReply");
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;

    if (typeof target === "string") {
      try {
        const res = await hub.waitPrompt(target, {
          timeoutMs,
          signal: options.signal,
        });
        return promptRecordToAskResult(res.prompt, {
          match: options.match,
          caseSensitive: options.caseSensitive,
          timedOutWait: res.timedOutWait,
        });
      } catch (error) {
        if (isAbortError(error) || options.signal?.aborted === true) {
          return {
            status: "cancelled",
            promptId: target,
            telegramMessageId: null,
            matched: false,
            text: null,
            value: null,
            source: null,
            answerMessageId: null,
            answeredAt: null,
          };
        }
        throw error;
      }
    }

    try {
      const res = await hub.waitMessage(target, {
        to: options.to,
        timeoutMs,
        allowUnreplied: options.allowUnreplied,
        signal: options.signal,
      });
      if (res.status !== "replied" || res.replies.length === 0) {
        return {
          status: "timed_out",
          promptId: "",
          telegramMessageId: target,
          matched: false,
          text: null,
          value: null,
          source: null,
          answerMessageId: null,
          answeredAt: null,
        };
      }

      const matchingReply =
        options.match === undefined
          ? res.replies.at(0)
          : (res.replies.find((r) =>
              matchesReply(r.text, options.match, {
                caseSensitive: options.caseSensitive,
              })
            ) ?? res.replies.at(-1));

      if (matchingReply === undefined) {
        return {
          status: "timed_out",
          promptId: "",
          telegramMessageId: target,
          matched: false,
          text: null,
          value: null,
          source: null,
          answerMessageId: null,
          answeredAt: null,
        };
      }

      const matched = matchesReply(matchingReply.text, options.match, {
        caseSensitive: options.caseSensitive,
      });

      return {
        status: "answered",
        promptId: matchingReply.promptId ?? "",
        telegramMessageId: target,
        matched,
        text: matchingReply.text,
        value: matchingReply.text,
        source:
          matchingReply.replyToMessageId === target ? "reply" : "unreplied",
        answerMessageId: matchingReply.telegramMessageId,
        answeredAt: matchingReply.createdAt,
      };
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted === true) {
        return {
          status: "cancelled",
          promptId: "",
          telegramMessageId: target,
          matched: false,
          text: null,
          value: null,
          source: null,
          answerMessageId: null,
          answeredAt: null,
        };
      }
      throw error;
    }
  };

  const handleActions: MessageHandleActions = {
    editMessage,
    deleteMessage,
    waitForReply,
    getReplies,
  };

  const send: PulsegramClient["send"] = async (text, options) => {
    const source = options.source ?? defaultSource;
    const buttons = normalizeButtons(options.buttons);
    assertMutuallyExclusiveButtons(buttons, options.inlineButtons);
    const mergedOptions: SendOptions = { ...options, source };

    return await withDirectFallback(
      "send",
      async () => {
        const result = await hub.sendMessage({
          to: mergedOptions.to,
          text,
          level: mergedOptions.level,
          title: mergedOptions.title,
          source: mergedOptions.source,
          fields: mergedOptions.fields,
          silent: mergedOptions.silent,
          force: mergedOptions.force,
          dedupeKey: mergedOptions.dedupeKey,
          cooldownMs: mergedOptions.cooldownMs,
          buttons,
          inlineButtons: mergedOptions.inlineButtons,
          ttlMs: mergedOptions.ttlMs,
          allowUnreplied: mergedOptions.allowUnreplied,
          editOnClose: mergedOptions.editOnClose,
          oversizeMode: mergedOptions.oversizeMode,
          oversizeFilename: mergedOptions.oversizeFilename,
          replyToMessageId: mergedOptions.replyToMessageId,
        });
        return createMessageHandle(
          {
            chatId: result.chatId,
            id: result.messageId,
            telegramMessageId: result.telegramMessageId,
            promptId: result.promptId,
            shortId: result.shortId,
            suppressed: result.suppressed,
            suppressedCount: result.suppressedCount,
            muted: result.muted,
            deliveredVia: "hub",
          },
          handleActions
        );
      },
      async () => {
        const receiver = resolveLocalSingleReceiver(config, mergedOptions.to);
        const tgId = await sendDirectTextChunks(
          getTelegramClient(),
          receiver.userId,
          text,
          mergedOptions
        );
        return createMessageHandle(
          {
            chatId: receiver.userId,
            id: null,
            telegramMessageId: tgId,
            promptId: null,
            shortId: null,
            suppressed: false,
            suppressedCount: 0,
            muted: false,
            deliveredVia: "direct",
          },
          handleActions
        );
      }
    );
  };

  const broadcast: PulsegramClient["broadcast"] = async (text, options) => {
    const hasTo = options.to !== undefined && options.to.length > 0;
    const hasAll = options.all === true;
    if (!hasTo && !hasAll) {
      throw createValidationError(
        'Specify either "to" (array of user IDs / @usernames) or "all: true".'
      );
    }
    if (hasTo && hasAll) {
      throw createValidationError('Cannot specify both "to" and "all: true".');
    }
    const source = options.source ?? defaultSource;
    const buttons = normalizeButtons(options.buttons);
    assertMutuallyExclusiveButtons(buttons, options.inlineButtons);

    return await withDirectFallback<BroadcastResult>(
      "broadcast",
      async () => {
        const result = await hub.broadcastMessage({
          to: options.to,
          all: options.all,
          text,
          level: options.level,
          title: options.title,
          source,
          fields: options.fields,
          silent: options.silent,
          force: options.force,
          dedupeKey: options.dedupeKey,
          cooldownMs: options.cooldownMs,
          buttons,
          inlineButtons: options.inlineButtons,
          ttlMs: options.ttlMs,
          allowUnreplied: options.allowUnreplied,
          editOnClose: options.editOnClose,
          oversizeMode: options.oversizeMode,
          oversizeFilename: options.oversizeFilename,
          replyToMessageId: options.replyToMessageId,
        });
        return { ...result, deliveredVia: "hub" as const };
      },
      async () => {
        const receivers = resolveLocalTargetReceivers(
          config,
          options.to,
          options.all
        );
        const telegram = getTelegramClient();
        const results = await runBroadcastSequentially(
          receivers,
          async (receiver) =>
            await sendDirectTextChunks(telegram, receiver.userId, text, {
              ...options,
              source,
            })
        );
        return summarizeDirectBroadcast(results);
      }
    );
  };

  const notify: PulsegramClient["notify"] = async (options) => {
    const { text, ...rest } = options;
    return await send(text, rest);
  };

  const sendFile: PulsegramClient["sendFile"] = async (file, options) => {
    const source = options.source ?? defaultSource;
    const buttons = normalizeButtons(options.buttons);
    assertMutuallyExclusiveButtons(buttons, options.inlineButtons);
    const kind = options.kind ?? "document";

    return await withDirectFallback(
      "sendFile",
      async () => {
        const result = await hub.sendFile(file, {
          ...options,
          kind,
          source,
          buttons,
        });
        return createMessageHandle(
          {
            chatId: result.chatId,
            id: result.messageId,
            telegramMessageId: result.telegramMessageId,
            promptId: result.promptId,
            shortId: result.shortId,
            suppressed: result.suppressed,
            suppressedCount: result.suppressedCount,
            muted: result.muted,
            deliveredVia: "hub",
          },
          handleActions
        );
      },
      async () => {
        const receiver = resolveLocalSingleReceiver(config, options.to);
        const upload = toTelegramUploadInput(file);
        const telegram = getTelegramClient();
        const replyMarkup =
          options.inlineButtons === undefined
            ? undefined
            : buildCustomInlineKeyboard(options.inlineButtons);
        const sent =
          kind === "photo"
            ? await telegram.sendPhoto({
                chatId: receiver.userId,
                file: upload,
                caption: options.caption,
                disableNotification: options.silent,
                replyToMessageId: options.replyToMessageId,
                replyMarkup,
              })
            : await telegram.sendDocument({
                chatId: receiver.userId,
                file: upload,
                caption: options.caption,
                disableNotification: options.silent,
                replyToMessageId: options.replyToMessageId,
                replyMarkup,
              });
        return createMessageHandle(
          {
            chatId: receiver.userId,
            id: null,
            telegramMessageId: sent.message_id,
            promptId: null,
            shortId: null,
            suppressed: false,
            suppressedCount: 0,
            muted: false,
            deliveredVia: "direct",
          },
          handleActions
        );
      }
    );
  };

  const broadcastFile: PulsegramClient["broadcastFile"] = async (
    file,
    options
  ) => {
    const hasTo = options.to !== undefined && options.to.length > 0;
    const hasAll = options.all === true;
    if (!hasTo && !hasAll) {
      throw createValidationError(
        'Specify either "to" (array of user IDs / @usernames) or "all: true".'
      );
    }
    if (hasTo && hasAll) {
      throw createValidationError('Cannot specify both "to" and "all: true".');
    }
    const source = options.source ?? defaultSource;
    const buttons = normalizeButtons(options.buttons);
    assertMutuallyExclusiveButtons(buttons, options.inlineButtons);
    const kind = options.kind ?? "document";

    return await withDirectFallback<BroadcastResult>(
      "broadcastFile",
      async () => {
        const result = await hub.broadcastFile(file, {
          ...options,
          kind,
          source,
          buttons,
        });
        return { ...result, deliveredVia: "hub" as const };
      },
      async () => {
        const receivers = resolveLocalTargetReceivers(
          config,
          options.to,
          options.all
        );
        const upload = toTelegramUploadInput(file);
        const telegram = getTelegramClient();
        const replyMarkup =
          options.inlineButtons === undefined
            ? undefined
            : buildCustomInlineKeyboard(options.inlineButtons);
        const results = await runBroadcastSequentially(
          receivers,
          async (receiver) => {
            const sent =
              kind === "photo"
                ? await telegram.sendPhoto({
                    chatId: receiver.userId,
                    file: upload,
                    caption: options.caption,
                    disableNotification: options.silent,
                    replyToMessageId: options.replyToMessageId,
                    replyMarkup,
                  })
                : await telegram.sendDocument({
                    chatId: receiver.userId,
                    file: upload,
                    caption: options.caption,
                    disableNotification: options.silent,
                    replyToMessageId: options.replyToMessageId,
                    replyMarkup,
                  });
            return sent.message_id;
          }
        );
        return summarizeDirectBroadcast(results);
      }
    );
  };

  const ask: PulsegramClient["ask"] = async (question, options) => {
    await ensureHubReady("ask");

    const timeoutMs = Math.max(
      100,
      options.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS
    );
    const baseTtlMs = options.ttlMs ?? timeoutMs;
    const onMismatch = options.onMismatch ?? "resolve";
    const maxReprompts = options.maxReprompts ?? DEFAULT_MAX_REPROMPTS;
    const repromptPrefix = options.repromptMessage ?? DEFAULT_REPROMPT_PREFIX;
    const buttons = normalizeButtons(options.buttons);
    const source = options.source ?? defaultSource;
    const deadline = Date.now() + timeoutMs;

    const isSignalAborted = (): boolean => options.signal?.aborted === true;

    const runAttempt = async (attempt: number): Promise<AskResult> => {
      if (isSignalAborted()) {
        return {
          status: "cancelled",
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

      const remainingWaitMs = Math.max(50, deadline - Date.now());
      const promptTtlMs =
        attempt === 0 ? baseTtlMs : Math.max(100, remainingWaitMs);
      const promptText =
        attempt === 0 ? question : `${repromptPrefix}\n\n${question}`;

      const created = await hub.createPrompt({
        to: options.to,
        text: promptText,
        source,
        buttons,
        ttlMs: promptTtlMs,
        allowUnreplied: options.allowUnreplied,
        editOnClose: options.editOnClose,
        correlationId: options.correlationId,
        silent: options.silent,
      });

      let waitRes;
      try {
        waitRes = await hub.waitPrompt(created.promptId, {
          timeoutMs: remainingWaitMs,
          signal: options.signal,
        });
      } catch (error) {
        if (isAbortError(error) || isSignalAborted()) {
          try {
            await hub.cancelPrompt(created.promptId);
          } catch {
            // Best-effort cancel on caller abort
          }
          return {
            status: "cancelled",
            promptId: created.promptId,
            telegramMessageId: created.telegramMessageId,
            matched: false,
            text: null,
            value: null,
            source: null,
            answerMessageId: null,
            answeredAt: null,
          };
        }
        throw error;
      }

      const result = promptRecordToAskResult(waitRes.prompt, {
        match: options.match,
        caseSensitive: options.caseSensitive,
        timedOutWait: waitRes.timedOutWait,
      });

      if (
        result.status === "answered" &&
        !result.matched &&
        onMismatch === "reprompt" &&
        attempt < maxReprompts &&
        deadline - Date.now() > MIN_REPROMPT_BUDGET_MS
      ) {
        return await runAttempt(attempt + 1);
      }

      return result;
    };

    return await runAttempt(0);
  };

  const client: PulsegramClient = {
    notify,
    send,
    broadcast,
    sendFile,
    broadcastFile,
    ask,
    waitForReply,
    getReplies,
    getMessages: async (filter) => {
      await ensureHubReady("getMessages");
      return await hub.listMessages(filter);
    },
    editMessage,
    deleteMessage,
    listPrompts: async (filter) => {
      await ensureHubReady("listPrompts");
      return await hub.listPrompts(filter);
    },
    cancelPrompt: async (promptId) => {
      await ensureHubReady("cancelPrompt");
      return await hub.cancelPrompt(promptId);
    },
    cancelAllPrompts: async (opts) => {
      await ensureHubReady("cancelAllPrompts");
      return await hub.cancelAllPrompts(opts);
    },
    listReceivers: async () => {
      await ensureHubReady("listReceivers");
      return await hub.listReceivers();
    },
    removeReceiver: async (target) => {
      await ensureHubReady("removeReceiver");
      return await hub.removeReceiver(target);
    },
    downloadFile: async (fileId) => {
      await ensureHubReady("downloadFile");
      return await hub.downloadFile(fileId);
    },
    getStatus: async () => {
      await ensureHubReady("getStatus");
      return await hub.status();
    },
    subscribe: (handlers, signal) => {
      if (mode === "direct") {
        throw createHubUnavailableError(
          "subscribe requires the pulsegram hub daemon and cannot run in direct mode."
        );
      }

      const controller = new AbortController();
      const onExternalAbort = () => {
        controller.abort(signal?.reason);
      };
      if (signal?.aborted === true) {
        controller.abort(signal.reason);
      } else {
        signal?.addEventListener("abort", onExternalAbort, { once: true });
      }

      let innerUnsub: (() => void) | null = null;

      const start = async (): Promise<void> => {
        try {
          await ensureHubReady("subscribe");
          if (controller.signal.aborted) {
            return;
          }
          innerUnsub = hub.subscribe(handlers, controller.signal);
        } catch (error) {
          if (!controller.signal.aborted && !isAbortError(error)) {
            handlers.onError?.(
              error instanceof Error ? error : new Error(String(error))
            );
          }
        }
      };

      void start();

      return () => {
        signal?.removeEventListener("abort", onExternalAbort);
        controller.abort();
        innerUnsub?.();
      };
    },
    attachBot: async (bot, options) => {
      await ensureHubReady("attachBot");
      return await connectRemoteBot(bot, {
        ...options,
        hubUrl: config.hubUrl,
        hubSecret: config.hubSecret,
        dataDir: config.dataDir,
        logger: options?.logger ?? logger,
        existingClient: client,
      });
    },
  };

  return client;
};
