import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { ZodError } from "zod";

import pkg from "../../package.json" with { type: "json" };
import { resolveBotExtensionInput } from "../bot/builder.js";
import type { BotExtensionInput } from "../bot/builder.js";
import { buildCustomInlineKeyboard } from "../bot/buttons.js";
import type { InlineButtonSpec } from "../bot/buttons.js";
import type { BotHubHelpers } from "../bot/context.js";
import { resolveBotCopy } from "../bot/copy.js";
import type { ResolvedBotCopy } from "../bot/copy.js";
import { createFlowManager } from "../bot/flows.js";
import type { BotFlowManager } from "../bot/flows.js";
import { createTaskRegistry } from "../bot/tasks.js";
import type { BotExtension } from "../bot/types.js";
import { validateBotExtension } from "../bot/validate.js";
import {
  ensureHubSecret,
  formatHostForUrl,
  isLocalHost,
} from "../core/config.js";
import {
  createAuthError,
  createValidationError,
  PulsegramError,
} from "../core/errors.js";
import { formatAlertHtmlChunks, formatAlertPlainText } from "../core/format.js";
import { createLogger } from "../core/logger.js";
import type { Logger } from "../core/logger.js";
import { hasRegistrationPassword } from "../core/password.js";
import type {
  AlertLevel,
  MessageRecord,
  PromptButton,
  PromptRecord,
  PromptStatus,
  ReceiverRecord,
  ReceiverTarget,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import { openPulsegramDatabase } from "../db/database.js";
import type { PulsegramDatabase } from "../db/database.js";
import { createRepositories } from "../db/repositories.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type {
  BroadcastItemResult,
  ButtonInput,
  MessageHandle,
} from "../sdk/types.js";
import { buildInlineKeyboard } from "../telegram/callback.js";
import {
  TELEGRAM_MAX_UPLOAD_BYTES,
  TelegramClient,
} from "../telegram/client.js";
import type { TelegramUploadInput } from "../telegram/client.js";
import { abortableSleep } from "../telegram/retry.js";
import { tryDispatchBotRoutes } from "./bot-routes.js";
import { syncDefaultBotCommands } from "./commands.js";
import { createHubEventBus } from "./events.js";
import type { HubEventBus, HubStatusSnapshot } from "./events.js";
import {
  MAX_MULTIPART_BODY_BYTES,
  parseBoolQuery,
  parseIntParam,
  parseMultipartFormData,
  readJsonBody,
  readRawBody,
  sendError,
  sendJson,
  verifyBearerToken,
} from "./http-helpers.js";
import { removeDaemonPid, writeDaemonPid } from "./lifecycle.js";
import { TG_PROMPT_FOOTERS } from "./messages.js";
import { createTelegramPoller } from "./poller.js";
import type { TelegramPoller } from "./poller.js";
import {
  createRemoteExtensionBridge,
  STATIC_EXTENSION_CONFLICT_MESSAGE,
} from "./remote-bridge.js";
import type { RemoteExtensionBridge } from "./remote-bridge.js";
import {
  createUpdateRouter,
  REGISTRATION_PASSWORD_HASH_STATE_KEY,
} from "./router.js";
import type { UpdateRouter } from "./router.js";
import {
  AlertLevelSchema,
  CreatePromptBodySchema,
  EditMessageBodySchema,
  InlineButtonsRowsSchema,
  PromptButtonSchema,
  SendFileJsonBodySchema,
  SendMessageBodySchema,
} from "./schemas.js";
import { createPromptSweeper } from "./sweeper.js";
import type { PromptSweeper } from "./sweeper.js";

export const PULSEGRAM_VERSION: string = pkg.version;
const DEFAULT_BUTTON_PROMPT_TTL_MS = 900_000;

export interface HubDaemonOptions {
  readonly config: ResolvedPulsegramConfig;
  readonly listenPort?: number | undefined;
  readonly logger?: Logger | undefined;
  readonly pollTimeoutSeconds?: number | undefined;
  readonly sweeperIntervalMs?: number | undefined;
  readonly sseHeartbeatMs?: number | undefined;
  readonly passwordEntryTtlMs?: number | undefined;
  readonly startPoller?: boolean | undefined;
  readonly extension?: BotExtensionInput | undefined;
}

export interface HubDaemon {
  readonly host: string;
  readonly port: number;
  readonly hubUrl: string;
  readonly hubSecret: string;
  readonly database: PulsegramDatabase;
  readonly repos: PulsegramRepositories;
  readonly events: HubEventBus;
  readonly poller: TelegramPoller;
  readonly sweeper: PromptSweeper;
  readonly closed: Promise<void>;
  readonly close: () => Promise<void>;
}

const isMutedNow = (
  repos: PulsegramRepositories,
  chatId: number,
  level: AlertLevel | undefined,
  force: boolean | undefined
): boolean => {
  if (force === true || level === "critical") {
    return false;
  }
  const mutedUntil = repos.getReceiverMutedUntil(chatId);
  return mutedUntil !== null && mutedUntil > Date.now();
};

const parseToField = (
  raw: string | undefined
): ReceiverTarget | ReceiverTarget[] | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter(
          (item): item is ReceiverTarget =>
            (typeof item === "number" &&
              Number.isSafeInteger(item) &&
              item > 0) ||
            (typeof item === "string" && item.trim().length > 0)
        );
      }
    } catch {
      throw createValidationError('Invalid "to" JSON array in multipart form');
    }
  }
  if (/^\d+$/u.test(trimmed)) {
    const parsedNum = Number(trimmed);
    if (Number.isSafeInteger(parsedNum) && parsedNum > 0) {
      return parsedNum;
    }
  }
  return trimmed;
};

const resolveSingleReceiverOrThrow = (
  repos: PulsegramRepositories,
  target: ReceiverTarget
): ReceiverRecord => {
  const receiver = repos.resolveReceiver(target);
  if (receiver === null) {
    throw createAuthError(
      `Recipient "${String(target)}" is not registered. Ask them to send /start and the registration password to the bot first.`
    );
  }
  return receiver;
};

const resolveTargetReceiversOrThrow = (
  repos: PulsegramRepositories,
  to: ReceiverTarget | readonly ReceiverTarget[] | undefined,
  all: boolean | undefined
): { readonly receivers: ReceiverRecord[]; readonly isBroadcast: boolean } => {
  if (all === true) {
    const receivers = repos.listReceivers();
    if (receivers.length === 0) {
      throw createValidationError(
        "No registered receivers. Ask users to send /start and the registration password to the bot first."
      );
    }
    return { receivers, isBroadcast: true };
  }
  if (to === undefined) {
    throw createValidationError(
      'Specify either "to" (user ID / @username) or "all: true".'
    );
  }
  const isBroadcast = Array.isArray(to);
  const targets: readonly ReceiverTarget[] = isBroadcast ? to : [to];
  const seen = new Set<number>();
  const resolved: ReceiverRecord[] = [];
  for (const target of targets) {
    const receiver = resolveSingleReceiverOrThrow(repos, target);
    if (!seen.has(receiver.userId)) {
      seen.add(receiver.userId);
      resolved.push(receiver);
    }
  }
  return { receivers: resolved, isBroadcast };
};

const parsePromptStatusQuery = (
  raw: string | null
): PromptStatus | undefined => {
  if (
    raw === "pending" ||
    raw === "answered" ||
    raw === "timed_out" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  return undefined;
};

const parseMultipartButtonsJson = (
  raw: string | undefined
): PromptButton[] | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      "Invalid buttons JSON in multipart form",
      { cause: error }
    );
  }
  const parsedButtons = PromptButtonSchema.array()
    .max(32)
    .safeParse(parsedJson);
  if (!parsedButtons.success) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      `Invalid buttons JSON: ${parsedButtons.error.message}`
    );
  }
  return parsedButtons.data;
};

const parseMultipartInlineButtonsJson = (
  raw: string | undefined
): readonly (readonly InlineButtonSpec[])[] | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      "Invalid inlineButtons JSON in multipart form",
      { cause: error }
    );
  }
  const parsed = InlineButtonsRowsSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      `Invalid inlineButtons JSON: ${parsed.error.message}`
    );
  }
  return parsed.data;
};

const parseMultipartFileRequest = async (
  req: IncomingMessage,
  contentType: string
): Promise<{
  readonly to?: ReceiverTarget | readonly ReceiverTarget[] | undefined;
  readonly all?: boolean | undefined;
  readonly upload: TelegramUploadInput;
  readonly kind: "photo" | "document";
  readonly caption?: string | undefined;
  readonly level?: AlertLevel | undefined;
  readonly source?: string | undefined;
  readonly silent?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly dedupeKey?: string | undefined;
  readonly cooldownMs?: number | undefined;
  readonly buttons?: readonly PromptButton[] | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly replyToMessageId?: number | undefined;
}> => {
  const rawBuf = await readRawBody(req, MAX_MULTIPART_BODY_BYTES);
  const { fields, files } = parseMultipartFormData(rawBuf, contentType);

  const filePart = files.get("file");
  if (filePart === undefined) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      'Multipart upload requires a "file" field'
    );
  }
  if (filePart.data.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      `File exceeds Telegram's 50MB upload limit (${String(filePart.data.byteLength)} bytes)`
    );
  }

  const strField = (name: string): string | undefined => {
    const val = fields.get(name);
    return val !== undefined && val.length > 0 ? val : undefined;
  };
  const boolField = (name: string): boolean | undefined => {
    const val = strField(name);
    if (val === "true" || val === "1") {
      return true;
    }
    if (val === "false" || val === "0") {
      return false;
    }
    return undefined;
  };
  const intField = (name: string): number | undefined => {
    const val = strField(name);
    return val === undefined ? undefined : (parseIntParam(val) ?? undefined);
  };

  const buttons = parseMultipartButtonsJson(strField("buttons"));
  const inlineButtons = parseMultipartInlineButtonsJson(
    strField("inlineButtons")
  );
  if (
    buttons !== undefined &&
    buttons.length > 0 &&
    inlineButtons !== undefined
  ) {
    throw createValidationError(
      'Cannot specify both "buttons" and "inlineButtons".'
    );
  }

  let levelParsed: AlertLevel | undefined;
  const levelRaw = strField("level");
  if (levelRaw !== undefined) {
    const parsedLevel = AlertLevelSchema.safeParse(levelRaw);
    if (!parsedLevel.success) {
      throw new PulsegramError(
        "VALIDATION_ERROR",
        `Invalid alert level "${levelRaw}"`
      );
    }
    levelParsed = parsedLevel.data;
  }

  const to = parseToField(strField("to"));
  const all = boolField("all");
  if (to === undefined && all !== true) {
    throw createValidationError(
      'Specify either "to" (user ID / @username) or "all: true".'
    );
  }
  if (to !== undefined && all === true) {
    throw createValidationError('Cannot specify both "to" and "all: true".');
  }

  return {
    to,
    all,
    upload: {
      buffer: filePart.data,
      filename: strField("filename") ?? filePart.filename,
      mimeType: strField("mimeType") ?? filePart.mimeType,
    },
    kind: strField("kind") === "photo" ? "photo" : "document",
    caption: strField("caption"),
    level: levelParsed,
    source: strField("source"),
    silent: boolField("silent"),
    force: boolField("force"),
    dedupeKey: strField("dedupeKey"),
    cooldownMs: intField("cooldownMs"),
    buttons,
    inlineButtons,
    ttlMs: intField("ttlMs"),
    allowUnreplied: boolField("allowUnreplied"),
    editOnClose: boolField("editOnClose"),
    replyToMessageId: intField("replyToMessageId"),
  };
};

interface HubRuntime {
  readonly config: ResolvedPulsegramConfig;
  readonly hubSecret: string;
  readonly startedAtMs: number;
  readonly database: PulsegramDatabase;
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly events: HubEventBus;
  readonly router: UpdateRouter;
  readonly flows: BotFlowManager;
  readonly bridge: RemoteExtensionBridge;
  readonly poller: TelegramPoller;
  readonly sweeper: PromptSweeper;
  readonly logger: Logger;
  readonly sseHeartbeatMs: number;
  readonly triggerShutdown: () => void;
}

const getActiveCopy = (rt: HubRuntime): ResolvedBotCopy =>
  resolveBotCopy(rt.router.getExtension());

const buildStatusSnapshot = (rt: HubRuntime): HubStatusSnapshot => {
  const pollerState = rt.poller.getState();
  return {
    polling: pollerState.running,
    conflict: pollerState.conflict,
    lastError: pollerState.lastError,
    lastUpdateId: rt.repos.getLastUpdateId(),
    pendingPrompts: rt.repos.countPendingPrompts(),
    receiverCount: rt.repos.countReceivers(),
  };
};

const checkMuteOrDedupe = (
  rt: HubRuntime,
  chatId: number,
  params: {
    readonly level?: AlertLevel | undefined;
    readonly force?: boolean | undefined;
    readonly dedupeKey?: string | undefined;
    readonly cooldownMs?: number | undefined;
  }
):
  | { readonly blocked: true; readonly response: Record<string, unknown> }
  | { readonly blocked: false; readonly previousSuppressed: number } => {
  if (isMutedNow(rt.repos, chatId, params.level, params.force)) {
    return {
      blocked: true,
      response: {
        chatId,
        messageId: null,
        telegramMessageId: null,
        suppressed: false,
        suppressedCount: 0,
        muted: true,
        promptId: null,
        shortId: null,
      },
    };
  }

  if (params.dedupeKey !== undefined && (params.cooldownMs ?? 0) > 0) {
    const dedupe = rt.repos.checkDedupe(
      chatId,
      params.dedupeKey,
      params.cooldownMs ?? 0
    );
    if (dedupe.suppressed) {
      return {
        blocked: true,
        response: {
          chatId,
          messageId: null,
          telegramMessageId: null,
          suppressed: true,
          suppressedCount: dedupe.suppressedCount,
          muted: false,
          promptId: null,
          shortId: null,
        },
      };
    }
    return {
      blocked: false,
      previousSuppressed: dedupe.previousSuppressedCount,
    };
  }

  return { blocked: false, previousSuppressed: 0 };
};

const maybeCreateButtonPrompt = (
  rt: HubRuntime,
  chatId: number,
  params: {
    readonly text: string;
    readonly source?: string | undefined;
    readonly buttons?: readonly PromptButton[] | undefined;
    readonly inlineButtons?:
      | readonly (readonly InlineButtonSpec[])[]
      | undefined;
    readonly ttlMs?: number | undefined;
    readonly allowUnreplied?: boolean | undefined;
    readonly editOnClose: boolean;
  }
): {
  readonly prompt: PromptRecord | null;
  readonly replyMarkup: ReturnType<typeof buildInlineKeyboard> | undefined;
} => {
  if (params.inlineButtons !== undefined) {
    return {
      prompt: null,
      replyMarkup: buildCustomInlineKeyboard(params.inlineButtons),
    };
  }
  if (params.buttons === undefined || params.buttons.length === 0) {
    return { prompt: null, replyMarkup: undefined };
  }
  const ttlMs = params.ttlMs ?? DEFAULT_BUTTON_PROMPT_TTL_MS;
  const prompt = rt.repos.createPrompt({
    chatId,
    text: params.text,
    source: params.source ?? null,
    options: params.buttons,
    allowUnreplied: params.allowUnreplied ?? true,
    editOnClose: params.editOnClose,
    expiresAt: Date.now() + ttlMs,
  });
  return {
    prompt,
    replyMarkup: buildInlineKeyboard(prompt.shortId, params.buttons),
  };
};

const sendHtmlChunksSequentially = async (
  rt: HubRuntime,
  chatId: number,
  chunks: readonly string[],
  options: {
    readonly silent?: boolean | undefined;
    readonly replyToMessageId?: number | undefined;
    readonly replyMarkup?: ReturnType<typeof buildInlineKeyboard> | undefined;
  }
): Promise<Awaited<ReturnType<TelegramClient["sendMessage"]>>> => {
  const sendAt = async (
    idx: number,
    acc: Awaited<ReturnType<TelegramClient["sendMessage"]>>
  ): Promise<Awaited<ReturnType<TelegramClient["sendMessage"]>>> => {
    const chunk = chunks[idx];
    if (chunk === undefined) {
      return acc;
    }
    const isLast = idx === chunks.length - 1;
    const batch = await rt.telegram.sendMessage({
      chatId,
      text: chunk,
      isPreformattedHtml: true,
      parseMode: "HTML",
      disableNotification: options.silent,
      replyToMessageId: idx === 0 ? options.replyToMessageId : undefined,
      replyMarkup: isLast ? options.replyMarkup : undefined,
    });
    acc.push(...batch);
    return await sendAt(idx + 1, acc);
  };
  return await sendAt(0, []);
};

const deliverTextMessage = async (
  rt: HubRuntime,
  chatId: number,
  body: ReturnType<typeof SendMessageBodySchema.parse>,
  previousSuppressed: number,
  replyMarkup: ReturnType<typeof buildInlineKeyboard> | undefined
): Promise<number | null> => {
  const hasAlertFormatting =
    body.level !== undefined ||
    body.title !== undefined ||
    body.source !== undefined ||
    body.fields !== undefined ||
    previousSuppressed > 0;

  const activeCopy = getActiveCopy(rt);

  if (hasAlertFormatting) {
    const alertInput = {
      text: body.text,
      level: body.level,
      title: body.title,
      source: body.source,
      fields: body.fields,
      suppressedCount: previousSuppressed,
    };
    const htmlChunks = formatAlertHtmlChunks(alertInput);
    if (body.oversizeMode === "document" && htmlChunks.length > 1) {
      const plainText = formatAlertPlainText(alertInput);
      const docMessage = await rt.telegram.sendDocument({
        chatId,
        file: {
          buffer: Buffer.from(plainText, "utf-8"),
          filename: body.oversizeFilename ?? "message.txt",
          mimeType: "text/plain; charset=utf-8",
        },
        caption: activeCopy.oversizeDocumentCaption,
        parseMode: null,
        disableNotification: body.silent,
        replyToMessageId: body.replyToMessageId,
        replyMarkup,
      });
      return docMessage.message_id;
    }

    const sentChunks = await sendHtmlChunksSequentially(
      rt,
      chatId,
      htmlChunks,
      {
        silent: body.silent,
        replyToMessageId: body.replyToMessageId,
        replyMarkup,
      }
    );
    return sentChunks.at(-1)?.message_id ?? null;
  }

  const sentMessages = await rt.telegram.sendMessage({
    chatId,
    text: body.text,
    parseMode: "HTML",
    disableNotification: body.silent,
    replyToMessageId: body.replyToMessageId,
    replyMarkup,
    oversizeMode: body.oversizeMode,
    oversizeFilename: body.oversizeFilename,
    oversizeCaption: activeCopy.oversizeDocumentCaption,
  });

  return sentMessages.at(-1)?.message_id ?? null;
};

const recordDedupeIfConfigured = (
  rt: HubRuntime,
  chatId: number,
  dedupeKey: string | undefined,
  cooldownMs: number | undefined
): void => {
  if (dedupeKey !== undefined && (cooldownMs ?? 0) > 0) {
    rt.repos.recordDedupeDelivered(chatId, dedupeKey, cooldownMs ?? 0);
  }
};

const sendTextToSingleReceiver = async (
  rt: HubRuntime,
  chatId: number,
  body: ReturnType<typeof SendMessageBodySchema.parse>
): Promise<Record<string, unknown>> => {
  const gate = checkMuteOrDedupe(rt, chatId, body);
  if (gate.blocked) {
    return gate.response;
  }
  const { previousSuppressed } = gate;

  const { prompt: createdPrompt, replyMarkup } = maybeCreateButtonPrompt(
    rt,
    chatId,
    {
      text: body.text,
      source: body.source,
      buttons: body.buttons,
      inlineButtons: body.inlineButtons,
      ttlMs: body.ttlMs,
      allowUnreplied: body.allowUnreplied,
      editOnClose: body.editOnClose ?? true,
    }
  );

  let tgMessageId: number | null;
  try {
    tgMessageId = await deliverTextMessage(
      rt,
      chatId,
      body,
      previousSuppressed,
      replyMarkup
    );
  } catch (error) {
    if (createdPrompt !== null) {
      rt.repos.deletePrompt(createdPrompt.id);
    }
    throw error;
  }

  recordDedupeIfConfigured(rt, chatId, body.dedupeKey, body.cooldownMs);

  if (createdPrompt !== null && tgMessageId !== null) {
    rt.repos.setPromptTelegramMessageId(createdPrompt.id, tgMessageId);
  }

  const stored = rt.repos.insertMessage({
    direction: "outbound",
    telegramMessageId: tgMessageId,
    chatId,
    replyToMessageId: body.replyToMessageId ?? null,
    text: body.text,
    parseMode: "HTML",
    severity: body.level ?? null,
    source: body.source ?? null,
    title: body.title ?? null,
    fields: body.fields ?? null,
    promptId: createdPrompt?.id ?? null,
    silent: body.silent ?? false,
    suppressedCount: previousSuppressed,
  });

  return {
    chatId,
    messageId: stored.id,
    telegramMessageId: tgMessageId,
    suppressed: false,
    suppressedCount: previousSuppressed,
    muted: false,
    promptId: createdPrompt?.id ?? null,
    shortId: createdPrompt?.shortId ?? null,
  };
};

const summarizeBroadcastResults = (
  results: readonly Record<string, unknown>[]
): Record<string, unknown> => {
  let deliveredCount = 0;
  let mutedCount = 0;
  let suppressedCount = 0;
  let failedCount = 0;
  for (const item of results) {
    if (item.error !== undefined) {
      failedCount += 1;
    } else if (item.muted === true) {
      mutedCount += 1;
    } else if (item.suppressed === true) {
      suppressedCount += 1;
    } else {
      deliveredCount += 1;
    }
  }
  return {
    results,
    total: results.length,
    deliveredCount,
    mutedCount,
    suppressedCount,
    failedCount,
  };
};

const deliverBroadcastSequentially = async (
  receivers: readonly ReceiverRecord[],
  deliver: (receiver: ReceiverRecord) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>[]> => {
  const step = async (
    idx: number,
    acc: Record<string, unknown>[]
  ): Promise<Record<string, unknown>[]> => {
    const receiver = receivers[idx];
    if (receiver === undefined) {
      return acc;
    }
    try {
      acc.push(await deliver(receiver));
    } catch (error) {
      acc.push({
        chatId: receiver.userId,
        messageId: null,
        telegramMessageId: null,
        suppressed: false,
        suppressedCount: 0,
        muted: false,
        promptId: null,
        shortId: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return await step(idx + 1, acc);
  };
  return await step(0, []);
};

const handleSendMessageRoute = async (
  rt: HubRuntime,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const rawBody = await readJsonBody(req);
  const parsed = SendMessageBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    sendError(res, 400, "VALIDATION_ERROR", parsed.error.message);
    return;
  }
  const body = parsed.data;
  const { receivers, isBroadcast } = resolveTargetReceiversOrThrow(
    rt.repos,
    body.to,
    body.all
  );

  if (!isBroadcast) {
    const [only] = receivers;
    if (only === undefined) {
      throw createValidationError("No target receiver specified.");
    }
    const result = await sendTextToSingleReceiver(rt, only.userId, body);
    sendJson(res, 200, result);
    return;
  }

  const results = await deliverBroadcastSequentially(
    receivers,
    async (receiver) =>
      await sendTextToSingleReceiver(rt, receiver.userId, body)
  );
  sendJson(res, 200, summarizeBroadcastResults(results));
};

const deliverFileToTelegram = async (
  rt: HubRuntime,
  chatId: number,
  fileParams: Awaited<ReturnType<typeof parseMultipartFileRequest>>,
  replyMarkup: ReturnType<typeof buildInlineKeyboard> | undefined
): Promise<Awaited<ReturnType<TelegramClient["sendDocument"]>>> =>
  fileParams.kind === "photo"
    ? await rt.telegram.sendPhoto({
        chatId,
        file: fileParams.upload,
        caption: fileParams.caption,
        disableNotification: fileParams.silent,
        replyToMessageId: fileParams.replyToMessageId,
        replyMarkup,
      })
    : await rt.telegram.sendDocument({
        chatId,
        file: fileParams.upload,
        caption: fileParams.caption,
        disableNotification: fileParams.silent,
        replyToMessageId: fileParams.replyToMessageId,
        replyMarkup,
      });

const parseSendFileRequest = async (
  req: IncomingMessage,
  allowLocalFilePath: boolean
): Promise<Awaited<ReturnType<typeof parseMultipartFileRequest>>> => {
  const contentType = req.headers["content-type"] ?? "";
  if (contentType.includes("multipart/form-data")) {
    return await parseMultipartFileRequest(req, contentType);
  }
  if (!allowLocalFilePath) {
    throw new PulsegramError(
      "VALIDATION_ERROR",
      "JSON filePath uploads are only permitted on local hubs; send multipart/form-data instead."
    );
  }
  const rawBody = await readJsonBody(req);
  const parsed = SendFileJsonBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new PulsegramError("VALIDATION_ERROR", parsed.error.message);
  }
  const b = parsed.data;
  return {
    to: b.to,
    all: b.all,
    upload: {
      path: b.filePath,
      filename: b.filename,
      mimeType: b.mimeType,
    },
    kind: b.kind,
    caption: b.caption,
    level: b.level,
    source: b.source,
    silent: b.silent,
    force: b.force,
    dedupeKey: b.dedupeKey,
    cooldownMs: b.cooldownMs,
    buttons: b.buttons,
    inlineButtons: b.inlineButtons,
    ttlMs: b.ttlMs,
    allowUnreplied: b.allowUnreplied,
    editOnClose: b.editOnClose,
    replyToMessageId: b.replyToMessageId,
  };
};

const isFsValidationError = (error: unknown): boolean => {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  const { code } = error;
  return code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR";
};

const deliverFileWithCleanup = async (
  rt: HubRuntime,
  chatId: number,
  fileParams: Awaited<ReturnType<typeof parseMultipartFileRequest>>,
  createdPrompt: PromptRecord | null,
  replyMarkup: ReturnType<typeof buildInlineKeyboard> | undefined
): Promise<Awaited<ReturnType<TelegramClient["sendDocument"]>>> => {
  try {
    return await deliverFileToTelegram(rt, chatId, fileParams, replyMarkup);
  } catch (error) {
    if (createdPrompt !== null) {
      rt.repos.deletePrompt(createdPrompt.id);
    }
    if (isFsValidationError(error)) {
      throw new PulsegramError(
        "VALIDATION_ERROR",
        `Invalid local file path: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    throw error;
  }
};

const sendFileToSingleReceiver = async (
  rt: HubRuntime,
  chatId: number,
  fileParams: Awaited<ReturnType<typeof parseMultipartFileRequest>>
): Promise<Record<string, unknown>> => {
  const gate = checkMuteOrDedupe(rt, chatId, fileParams);
  if (gate.blocked) {
    return gate.response;
  }
  const { previousSuppressed } = gate;

  const { prompt: createdPrompt, replyMarkup } = maybeCreateButtonPrompt(
    rt,
    chatId,
    {
      text:
        fileParams.caption ??
        getActiveCopy(rt).messages.historyMediaPlaceholder,
      source: fileParams.source,
      buttons: fileParams.buttons,
      inlineButtons: fileParams.inlineButtons,
      ttlMs: fileParams.ttlMs,
      allowUnreplied: fileParams.allowUnreplied,
      editOnClose: fileParams.editOnClose ?? false,
    }
  );

  const sent = await deliverFileWithCleanup(
    rt,
    chatId,
    fileParams,
    createdPrompt,
    replyMarkup
  );

  recordDedupeIfConfigured(
    rt,
    chatId,
    fileParams.dedupeKey,
    fileParams.cooldownMs
  );

  if (createdPrompt !== null) {
    rt.repos.setPromptTelegramMessageId(createdPrompt.id, sent.message_id);
  }

  const stored = rt.repos.insertMessage({
    direction: "outbound",
    telegramMessageId: sent.message_id,
    chatId,
    replyToMessageId: fileParams.replyToMessageId ?? null,
    text: fileParams.caption ?? null,
    severity: fileParams.level ?? null,
    source: fileParams.source ?? null,
    promptId: createdPrompt?.id ?? null,
    silent: fileParams.silent ?? false,
    suppressedCount: previousSuppressed,
  });

  return {
    chatId,
    messageId: stored.id,
    telegramMessageId: sent.message_id,
    suppressed: false,
    suppressedCount: previousSuppressed,
    muted: false,
    promptId: createdPrompt?.id ?? null,
    shortId: createdPrompt?.shortId ?? null,
  };
};

const handleSendFileRoute = async (
  rt: HubRuntime,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const allowLocalFilePath =
    isLocalHost(rt.config.hubHost) && rt.config.isLocalHub;
  const fileParams = await parseSendFileRequest(req, allowLocalFilePath);
  const { receivers, isBroadcast } = resolveTargetReceiversOrThrow(
    rt.repos,
    fileParams.to,
    fileParams.all
  );

  if (!isBroadcast) {
    const [only] = receivers;
    if (only === undefined) {
      throw createValidationError("No target receiver specified.");
    }
    const result = await sendFileToSingleReceiver(rt, only.userId, fileParams);
    sendJson(res, 200, result);
    return;
  }

  const results = await deliverBroadcastSequentially(
    receivers,
    async (receiver) =>
      await sendFileToSingleReceiver(rt, receiver.userId, fileParams)
  );
  sendJson(res, 200, summarizeBroadcastResults(results));
};

const resolveOptionalQueryChatId = (
  repos: PulsegramRepositories,
  url: URL
): number | undefined => {
  const rawTo = url.searchParams.get("to") ?? url.searchParams.get("chatId");
  if (rawTo === null || rawTo.trim().length === 0) {
    return undefined;
  }
  return resolveSingleReceiverOrThrow(repos, rawTo.trim()).userId;
};

const handleWaitMessageRoute = (
  rt: HubRuntime,
  telegramMessageId: number,
  url: URL,
  _req: IncomingMessage,
  res: ServerResponse
): void => {
  const timeoutMs = Math.max(
    50,
    Math.min(
      300_000,
      parseIntParam(url.searchParams.get("timeoutMs") ?? undefined) ?? 30_000
    )
  );
  const allowUnreplied = parseBoolQuery(
    url.searchParams.get("allowUnreplied"),
    true
  );
  const chatId = resolveOptionalQueryChatId(rt.repos, url);

  // Check SQLite FIRST for already-arrived qualifying replies
  const existing = rt.repos.findRepliesForMessage(telegramMessageId, {
    chatId,
    allowUnreplied,
  });
  if (existing.length > 0) {
    sendJson(res, 200, { status: "replied", replies: existing });
    return;
  }

  let finished = false;
  const finish = (
    status: "replied" | "timed_out",
    replies: MessageRecord[]
  ) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    unsubscribe();
    res.off("close", onClose);
    sendJson(res, 200, { status, replies });
  };

  const onClose = () => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    unsubscribe();
  };

  const unsubscribe = rt.events.on("message.received", () => {
    const matched = rt.repos.findRepliesForMessage(telegramMessageId, {
      chatId,
      allowUnreplied,
    });
    if (matched.length > 0) {
      finish("replied", matched);
    }
  });

  const timer = setTimeout(() => {
    finish("timed_out", []);
  }, timeoutMs);

  res.once("close", onClose);
};

const handleCreatePromptRoute = async (
  rt: HubRuntime,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const rawBody = await readJsonBody(req);
  const parsed = CreatePromptBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    sendError(res, 400, "VALIDATION_ERROR", parsed.error.message);
    return;
  }
  const body = parsed.data;
  const receiver = resolveSingleReceiverOrThrow(rt.repos, body.to);
  const expiresAt = body.ttlMs === undefined ? null : Date.now() + body.ttlMs;

  const prompt = rt.repos.createPrompt({
    chatId: receiver.userId,
    text: body.text,
    source: body.source ?? null,
    options: body.buttons ?? null,
    allowUnreplied: body.allowUnreplied ?? true,
    correlationId: body.correlationId ?? null,
    expiresAt,
    editOnClose: body.editOnClose ?? true,
  });

  const replyMarkup =
    body.buttons !== undefined && body.buttons.length > 0
      ? buildInlineKeyboard(prompt.shortId, body.buttons)
      : undefined;

  let sent: Awaited<ReturnType<TelegramClient["sendMessage"]>>;
  try {
    sent = await rt.telegram.sendMessage({
      chatId: receiver.userId,
      text: body.text,
      parseMode: "HTML",
      disableNotification: body.silent,
      replyMarkup,
    });
  } catch (error) {
    rt.repos.deletePrompt(prompt.id);
    throw error;
  }

  const tgMessageId = sent.at(-1)?.message_id ?? null;
  if (tgMessageId !== null) {
    rt.repos.setPromptTelegramMessageId(prompt.id, tgMessageId);
  }

  rt.repos.insertMessage({
    direction: "outbound",
    telegramMessageId: tgMessageId,
    chatId: receiver.userId,
    text: body.text,
    parseMode: "HTML",
    source: body.source ?? null,
    promptId: prompt.id,
    silent: body.silent ?? false,
  });

  sendJson(res, 200, {
    chatId: receiver.userId,
    promptId: prompt.id,
    shortId: prompt.shortId,
    telegramMessageId: tgMessageId,
    expiresAt,
  });
};

const handleWaitPromptRoute = (
  rt: HubRuntime,
  promptIdOrShort: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): void => {
  const prompt =
    rt.repos.getPromptById(promptIdOrShort) ??
    rt.repos.getPromptByShortId(promptIdOrShort);
  if (prompt === null) {
    sendError(res, 404, "NOT_FOUND", `Prompt "${promptIdOrShort}" not found`);
    return;
  }

  // Check SQLite FIRST: return immediately if already closed
  if (prompt.status !== "pending") {
    sendJson(res, 200, { status: prompt.status, timedOutWait: false, prompt });
    return;
  }

  const timeoutMs = Math.max(
    50,
    Math.min(
      300_000,
      parseIntParam(url.searchParams.get("timeoutMs") ?? undefined) ?? 30_000
    )
  );

  let finished = false;
  const finish = (updated: PromptRecord, timedOutWait: boolean) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    unsubscribe();
    res.off("close", onClose);
    sendJson(res, 200, {
      status: updated.status,
      timedOutWait,
      prompt: updated,
    });
  };

  const onClose = () => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    unsubscribe();
  };

  const unsubscribe = rt.events.on("prompt.updated", (updated) => {
    if (updated.id === prompt.id && updated.status !== "pending") {
      finish(updated, false);
    }
  });

  const timer = setTimeout(() => {
    // Do NOT expire the prompt on wait timeout — prompt lifetime is owned by expires_at + sweeper
    const latest = rt.repos.getPromptById(prompt.id) ?? prompt;
    finish(latest, latest.status === "pending");
  }, timeoutMs);

  res.once("close", onClose);
};

const handleSseEventsRoute = (
  rt: HubRuntime,
  _req: IncomingMessage,
  res: ServerResponse
): void => {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(": connected\n\n");

  const writeEvent = (eventName: string, payload: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    }
  };

  const unsubPrompt = rt.events.on("prompt.updated", (p) => {
    writeEvent("prompt.updated", p);
  });
  const unsubMessage = rt.events.on("message.received", (m) => {
    writeEvent("message.received", m);
  });
  const unsubStatus = rt.events.on("status.changed", (s) => {
    writeEvent("status.changed", s);
  });
  const unsubReceiverAdded = rt.events.on("receiver.registered", (r) => {
    writeEvent("receiver.registered", r);
  });
  const unsubReceiverRemoved = rt.events.on("receiver.removed", (r) => {
    writeEvent("receiver.removed", r);
  });

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(": heartbeat\n\n");
    }
  }, rt.sseHeartbeatMs);
  heartbeat.unref();

  res.once("close", () => {
    clearInterval(heartbeat);
    unsubPrompt();
    unsubMessage();
    unsubStatus();
    unsubReceiverAdded();
    unsubReceiverRemoved();
  });
};

const routeMessageById = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const rawId = segments.at(2);
  const subAction = segments.at(3);
  const tgId = parseIntParam(rawId);
  if (tgId === null) {
    sendError(res, 400, "VALIDATION_ERROR", "Invalid telegramMessageId");
    return true;
  }

  if (subAction === undefined && method === "PATCH") {
    const rawBody = await readJsonBody(req);
    const parsed = EditMessageBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      sendError(res, 400, "VALIDATION_ERROR", parsed.error.message);
      return true;
    }
    const targetTo =
      parsed.data.to ??
      url.searchParams.get("to") ??
      url.searchParams.get("chatId") ??
      undefined;
    if (targetTo === undefined) {
      sendError(
        res,
        400,
        "VALIDATION_ERROR",
        'Editing a message requires "to" (user ID / @username).'
      );
      return true;
    }
    const receiver = resolveSingleReceiverOrThrow(rt.repos, targetTo);
    const replyMarkup =
      parsed.data.inlineButtons === undefined
        ? undefined
        : buildCustomInlineKeyboard(parsed.data.inlineButtons);
    await rt.telegram.editMessageText({
      chatId: receiver.userId,
      messageId: tgId,
      text: parsed.data.text,
      parseMode: parsed.data.parseMode,
      replyMarkup,
    });
    rt.repos.updateMessageText(receiver.userId, tgId, parsed.data.text);
    rt.repos.updatePromptTextByTelegramMessageId(
      receiver.userId,
      tgId,
      parsed.data.text
    );
    sendJson(res, 200, {
      ok: true,
      chatId: receiver.userId,
      telegramMessageId: tgId,
    });
    return true;
  }

  if (subAction === undefined && method === "DELETE") {
    const chatId = resolveOptionalQueryChatId(rt.repos, url);
    if (chatId === undefined) {
      sendError(
        res,
        400,
        "VALIDATION_ERROR",
        'Deleting a message requires "to" (user ID / @username).'
      );
      return true;
    }
    await rt.telegram.deleteMessage(chatId, tgId);
    rt.repos.deleteMessageByTelegramId(chatId, tgId);
    sendJson(res, 200, { ok: true, chatId, telegramMessageId: tgId });
    return true;
  }

  if (subAction === "replies" && method === "GET") {
    const allowUnreplied = parseBoolQuery(
      url.searchParams.get("allowUnreplied"),
      true
    );
    const chatId = resolveOptionalQueryChatId(rt.repos, url);
    const replies = rt.repos.findRepliesForMessage(tgId, {
      chatId,
      allowUnreplied,
    });
    sendJson(res, 200, { replies });
    return true;
  }

  if (subAction === "wait" && method === "GET") {
    handleWaitMessageRoute(rt, tgId, url, req, res);
    return true;
  }

  return false;
};

const routePromptById = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const promptId = segments.at(2);
  const subAction = segments.at(3);
  if (promptId === undefined || promptId.length === 0) {
    return false;
  }

  if (subAction === undefined && method === "GET") {
    const prompt =
      rt.repos.getPromptById(promptId) ?? rt.repos.getPromptByShortId(promptId);
    if (prompt === null) {
      sendError(res, 404, "NOT_FOUND", `Prompt "${promptId}" not found`);
      return true;
    }
    sendJson(res, 200, { prompt });
    return true;
  }

  if (subAction === "wait" && method === "GET") {
    handleWaitPromptRoute(rt, promptId, url, req, res);
    return true;
  }

  if (subAction === "cancel" && method === "POST") {
    const cancelled = rt.repos.cancelPromptIfPending(promptId);
    if (cancelled === null) {
      const existing =
        rt.repos.getPromptById(promptId) ??
        rt.repos.getPromptByShortId(promptId);
      if (existing === null) {
        sendError(res, 404, "NOT_FOUND", `Prompt "${promptId}" not found`);
        return true;
      }
      sendJson(res, 200, { cancelled: false, prompt: existing });
      return true;
    }
    rt.events.emit("prompt.updated", cancelled);
    await rt.router.markPromptClosedOnTelegram(
      cancelled,
      TG_PROMPT_FOOTERS.cancelledWithIcon
    );
    sendJson(res, 200, { cancelled: true, prompt: cancelled });
    return true;
  }

  return false;
};

const routeMessagesResource = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  if (segments.length === 2 && method === "POST") {
    await handleSendMessageRoute(rt, req, res);
    return true;
  }
  if (segments.length === 2 && method === "GET") {
    const chatId = resolveOptionalQueryChatId(rt.repos, url);
    const dirParam = url.searchParams.get("direction");
    const direction =
      dirParam === "inbound" || dirParam === "outbound" ? dirParam : undefined;
    const limit = parseIntParam(url.searchParams.get("limit") ?? undefined);
    const since = parseIntParam(url.searchParams.get("since") ?? undefined);
    const messages = rt.repos.listMessages({
      chatId,
      direction,
      limit: limit ?? 20,
      sinceMs: since ?? undefined,
    });
    sendJson(res, 200, { messages });
    return true;
  }
  if (segments.length === 3 && segments[2] === "file" && method === "POST") {
    await handleSendFileRoute(rt, req, res);
    return true;
  }
  if (segments.length >= 3) {
    return await routeMessageById(rt, method, segments, url, req, res);
  }
  return false;
};

const routePromptsResource = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  if (segments.length === 2 && method === "POST") {
    await handleCreatePromptRoute(rt, req, res);
    return true;
  }
  if (segments.length === 2 && method === "GET") {
    const chatId = resolveOptionalQueryChatId(rt.repos, url);
    const status = parsePromptStatusQuery(url.searchParams.get("status"));
    const limit = parseIntParam(url.searchParams.get("limit") ?? undefined);
    const prompts = rt.repos.listPrompts({
      chatId,
      status,
      limit: limit ?? 20,
    });
    sendJson(res, 200, { prompts });
    return true;
  }
  if (
    segments.length === 3 &&
    segments.at(2) === "cancel-all" &&
    method === "POST"
  ) {
    const chatId = resolveOptionalQueryChatId(rt.repos, url);
    const cancelled = rt.repos.cancelAllPendingPrompts({ chatId });
    await Promise.all(
      cancelled.map(async (prompt) => {
        rt.events.emit("prompt.updated", prompt);
        await rt.router.markPromptClosedOnTelegram(
          prompt,
          TG_PROMPT_FOOTERS.cancelledWithIcon
        );
      })
    );
    sendJson(res, 200, {
      cancelledCount: cancelled.length,
      prompts: cancelled,
    });
    return true;
  }
  if (segments.length >= 3) {
    return await routePromptById(rt, method, segments, url, req, res);
  }
  return false;
};

const routeReceiversResource = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  targetId: string | undefined,
  res: ServerResponse
): Promise<boolean> => {
  if (segments.length === 2 && method === "GET") {
    sendJson(res, 200, { receivers: rt.repos.listReceivers() });
    return true;
  }
  if (
    segments.length === 3 &&
    method === "DELETE" &&
    targetId !== undefined &&
    targetId.length > 0
  ) {
    const decoded = decodeURIComponent(targetId);
    const receiver = rt.repos.resolveReceiver(decoded);
    if (receiver === null) {
      sendError(res, 404, "NOT_FOUND", `Receiver "${decoded}" not found`);
      return true;
    }
    const removal = rt.repos.removeReceiver(receiver.userId);
    await Promise.all(
      removal.cancelledPrompts.map(async (prompt) => {
        rt.events.emit("prompt.updated", prompt);
        await rt.router.markPromptClosedOnTelegram(
          prompt,
          TG_PROMPT_FOOTERS.cancelled
        );
      })
    );
    if (removal.removed) {
      rt.events.emit("receiver.removed", { userId: receiver.userId });
      await rt.router.notifyRemovedByAdmin(
        receiver.userId,
        undefined,
        receiver
      );
    }
    sendJson(res, 200, { removed: removal.removed, receiver });
    return true;
  }
  return false;
};

const handleDownloadFileRoute = async (
  rt: HubRuntime,
  targetId: string,
  res: ServerResponse
): Promise<void> => {
  const downloaded = await rt.telegram.downloadFile(
    decodeURIComponent(targetId)
  );
  res.writeHead(200, {
    "content-type": "application/octet-stream",
    "content-length": downloaded.data.byteLength,
    "x-pulsegram-file-path": downloaded.filePath,
  });
  res.end(downloaded.data);
};

const tryDispatchCoreRoutes = async (
  rt: HubRuntime,
  method: string,
  segments: readonly string[],
  url: URL,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const [, resource, targetId] = segments;

  if (resource === "status" && method === "GET") {
    sendJson(res, 200, {
      ok: true,
      ...buildStatusSnapshot(rt),
      uptimeMs: Date.now() - rt.startedAtMs,
      version: PULSEGRAM_VERSION,
    });
    return true;
  }

  if (resource === "messages") {
    return await routeMessagesResource(rt, method, segments, url, req, res);
  }
  if (resource === "prompts") {
    return await routePromptsResource(rt, method, segments, url, req, res);
  }
  if (resource === "receivers") {
    return await routeReceiversResource(rt, method, segments, targetId, res);
  }
  return false;
};

const dispatchAuthenticatedRequest = async (
  rt: HubRuntime,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> => {
  const method = req.method ?? "GET";
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  const [prefix, resource, targetId] = segments;

  if (prefix !== "v1") {
    sendError(res, 404, "NOT_FOUND", "Route not found");
    return;
  }

  if (await tryDispatchCoreRoutes(rt, method, segments, url, req, res)) {
    return;
  }

  if (
    await tryDispatchBotRoutes(
      {
        repos: rt.repos,
        telegram: rt.telegram,
        flows: rt.flows,
        router: rt.router,
        bridge: rt.bridge,
        allowLocalFilePath:
          isLocalHost(rt.config.hubHost) && rt.config.isLocalHub,
      },
      method,
      segments,
      req,
      res
    )
  ) {
    return;
  }

  if (resource === "events" && segments.length === 2 && method === "GET") {
    handleSseEventsRoute(rt, req, res);
    return;
  }

  if (
    resource === "files" &&
    segments.length === 3 &&
    method === "GET" &&
    targetId !== undefined &&
    targetId.length > 0
  ) {
    await handleDownloadFileRoute(rt, targetId, res);
    return;
  }

  if (resource === "admin" && targetId === "shutdown" && method === "POST") {
    sendJson(res, 200, { ok: true });
    setImmediate(() => {
      rt.triggerShutdown();
    });
    return;
  }

  sendError(
    res,
    404,
    "NOT_FOUND",
    `Route not found: ${method} ${url.pathname}`
  );
};

const normalizeButtonInputs = (
  buttons: readonly ButtonInput[] | undefined
): PromptButton[] | undefined => {
  if (buttons === undefined || buttons.length === 0) {
    return undefined;
  }
  return buttons.map((btn) =>
    typeof btn === "string" ? { label: btn, value: btn } : btn
  );
};

const toBroadcastItemResult = (
  raw: Record<string, unknown>
): BroadcastItemResult => ({
  chatId: typeof raw.chatId === "number" ? raw.chatId : 0,
  messageId: typeof raw.messageId === "string" ? raw.messageId : null,
  telegramMessageId:
    typeof raw.telegramMessageId === "number" ? raw.telegramMessageId : null,
  promptId: typeof raw.promptId === "string" ? raw.promptId : null,
  shortId: typeof raw.shortId === "string" ? raw.shortId : null,
  suppressed: raw.suppressed === true,
  suppressedCount:
    typeof raw.suppressedCount === "number" ? raw.suppressedCount : 0,
  muted: raw.muted === true,
  error: typeof raw.error === "string" ? raw.error : undefined,
});

const createInProcessMessageHandle = (
  rt: HubRuntime,
  item: BroadcastItemResult
): MessageHandle => ({
  chatId: item.chatId,
  id: item.messageId,
  telegramMessageId: item.telegramMessageId,
  promptId: item.promptId,
  shortId: item.shortId,
  suppressed: item.suppressed,
  suppressedCount: item.suppressedCount,
  muted: item.muted,
  deliveredVia: "hub",
  edit: async (text, editOpts) => {
    if (item.telegramMessageId === null) {
      throw createValidationError(
        "Cannot edit a message without a telegramMessageId"
      );
    }
    const replyMarkup =
      editOpts?.inlineButtons === undefined
        ? undefined
        : buildCustomInlineKeyboard(editOpts.inlineButtons);
    await rt.telegram.editMessageText({
      chatId: item.chatId,
      messageId: item.telegramMessageId,
      text,
      parseMode:
        editOpts?.parseMode === undefined ? "HTML" : editOpts.parseMode,
      replyMarkup,
    });
    rt.repos.updateMessageText(item.chatId, item.telegramMessageId, text);
    rt.repos.updatePromptTextByTelegramMessageId(
      item.chatId,
      item.telegramMessageId,
      text
    );
  },
  delete: async () => {
    if (item.telegramMessageId === null) {
      return;
    }
    await rt.telegram.deleteMessage(item.chatId, item.telegramMessageId);
    rt.repos.deleteMessageByTelegramId(item.chatId, item.telegramMessageId);
  },
  waitForReply: async () => {
    await Promise.resolve();
    throw createValidationError(
      "Use ctx.ask() inside bot extension handlers instead of handle.waitForReply()"
    );
  },
  getReplies: async (opts) => {
    await Promise.resolve();
    if (item.telegramMessageId === null) {
      return [];
    }
    return rt.repos.findRepliesForMessage(item.telegramMessageId, {
      chatId: item.chatId,
      allowUnreplied: opts?.allowUnreplied ?? true,
    });
  },
});

const createInProcessHubHelpers = (
  getRuntime: () => HubRuntime
): BotHubHelpers => ({
  send: async (text, options) => {
    const rt = getRuntime();
    const receiver = resolveSingleReceiverOrThrow(rt.repos, options.to);
    const body = SendMessageBodySchema.parse({
      to: receiver.userId,
      text,
      level: options.level,
      title: options.title,
      source: options.source,
      fields: options.fields,
      silent: options.silent,
      force: options.force,
      dedupeKey: options.dedupeKey,
      cooldownMs: options.cooldownMs,
      buttons: normalizeButtonInputs(options.buttons),
      inlineButtons: options.inlineButtons,
      ttlMs: options.ttlMs,
      allowUnreplied: options.allowUnreplied,
      editOnClose: options.editOnClose,
      oversizeMode: options.oversizeMode,
      oversizeFilename: options.oversizeFilename,
      replyToMessageId: options.replyToMessageId,
    });
    const raw = await sendTextToSingleReceiver(rt, receiver.userId, body);
    return createInProcessMessageHandle(rt, toBroadcastItemResult(raw));
  },
  broadcast: async (text, options) => {
    const rt = getRuntime();
    const { receivers } = resolveTargetReceiversOrThrow(
      rt.repos,
      options.to,
      options.all
    );
    const body = SendMessageBodySchema.parse({
      all: options.all === true ? true : undefined,
      to: options.all === true ? undefined : options.to,
      text,
      level: options.level,
      title: options.title,
      source: options.source,
      fields: options.fields,
      silent: options.silent,
      force: options.force,
      dedupeKey: options.dedupeKey,
      cooldownMs: options.cooldownMs,
      buttons: normalizeButtonInputs(options.buttons),
      inlineButtons: options.inlineButtons,
      ttlMs: options.ttlMs,
      allowUnreplied: options.allowUnreplied,
      editOnClose: options.editOnClose,
      oversizeMode: options.oversizeMode,
      oversizeFilename: options.oversizeFilename,
      replyToMessageId: options.replyToMessageId,
    });
    const rawResults = await deliverBroadcastSequentially(
      receivers,
      async (receiver) =>
        await sendTextToSingleReceiver(rt, receiver.userId, body)
    );
    const items = rawResults.map((r) => toBroadcastItemResult(r));
    let deliveredCount = 0;
    let mutedCount = 0;
    let suppressedCount = 0;
    let failedCount = 0;
    for (const item of items) {
      if (item.error !== undefined) {
        failedCount += 1;
      } else if (item.muted) {
        mutedCount += 1;
      } else if (item.suppressed) {
        suppressedCount += 1;
      } else {
        deliveredCount += 1;
      }
    }
    return {
      results: items,
      total: items.length,
      deliveredCount,
      mutedCount,
      suppressedCount,
      failedCount,
      deliveredVia: "hub",
    };
  },
  listReceivers: async () => {
    await Promise.resolve();
    return getRuntime().repos.listReceivers();
  },
  removeReceiver: async (target) => {
    const rt = getRuntime();
    const receiver = resolveSingleReceiverOrThrow(rt.repos, target);
    const res = rt.repos.removeReceiver(receiver.userId);
    await Promise.all(
      res.cancelledPrompts.map(async (prompt) => {
        rt.events.emit("prompt.updated", prompt);
        await rt.router.markPromptClosedOnTelegram(
          prompt,
          TG_PROMPT_FOOTERS.cancelled
        );
      })
    );
    if (res.removed) {
      rt.events.emit("receiver.removed", { userId: receiver.userId });
      await rt.router.notifyRemovedByAdmin(
        receiver.userId,
        undefined,
        receiver
      );
    }
    return { removed: res.removed, receiver };
  },
  getStatus: async () => {
    await Promise.resolve();
    const rt = getRuntime();
    return {
      ok: true,
      ...buildStatusSnapshot(rt),
      uptimeMs: Date.now() - rt.startedAtMs,
      version: PULSEGRAM_VERSION,
    };
  },
});

const createDaemonLogger = (
  options: HubDaemonOptions,
  hubSecret: string
): Logger => {
  const { config } = options;
  const initialSecrets = [config.botToken, hubSecret];
  if (
    config.registrationPassword !== undefined &&
    config.registrationPassword.length > 0
  ) {
    initialSecrets.push(config.registrationPassword);
  }
  const logger =
    options.logger ??
    createLogger({
      scope: "pulsegram-hub",
      secrets: initialSecrets,
    });
  for (const secret of initialSecrets) {
    logger.addSecret(secret);
  }
  return logger;
};

const maybeWarnMissingRegistrationPassword = (
  options: HubDaemonOptions,
  extension: BotExtension | undefined,
  repos: PulsegramRepositories,
  logger: Logger
): void => {
  const handledByExtension =
    extension?.registration?.mode === "open" ||
    extension?.registration?.beforeRegister !== undefined;
  if (
    !handledByExtension &&
    !hasRegistrationPassword(options.config) &&
    repos.getState(REGISTRATION_PASSWORD_HASH_STATE_KEY) === null
  ) {
    logger.warn(
      "No registration password configured; self-registration via /start is disabled. Run `pulsegram init` or set PULSEGRAM_REGISTER_PASSWORD."
    );
  }
};

const REMOTE_EXTENSION_STREAM_PATH_REGEX =
  /^\/v1\/bot\/extension\/[^/]+\/stream$/u;

const isSseRequestPath = (pathname: string): boolean =>
  pathname === "/v1/events" ||
  REMOTE_EXTENSION_STREAM_PATH_REGEX.test(pathname);

export const startHubDaemon = async (
  options: HubDaemonOptions
): Promise<HubDaemon> => {
  const extension = resolveBotExtensionInput(options.extension);
  if (extension !== undefined) {
    validateBotExtension(extension);
  }

  const { config } = options;
  const hubSecret = config.hubSecret ?? ensureHubSecret(config.dataDir);
  const logger = createDaemonLogger(options, hubSecret);

  const startedAtMs = Date.now();
  const database = openPulsegramDatabase(config.dataDir);
  const repos = createRepositories(database);
  const events = createHubEventBus();
  const telegram = new TelegramClient({
    botToken: config.botToken,
    apiBaseUrl: config.apiBaseUrl,
  });

  const copy = resolveBotCopy(extension);
  maybeWarnMissingRegistrationPassword(options, extension, repos, logger);

  const tasks = createTaskRegistry(logger);
  const flows = createFlowManager({
    repos,
    telegram,
    events,
    logger,
    copy,
    markPromptClosedOnTelegram: async (prompt, footer) => {
      await runtime.router.markPromptClosedOnTelegram(prompt, footer);
    },
  });

  const bridge = createRemoteExtensionBridge({
    staticExtension: extension,
    getRouter: () => runtime.router,
    telegram,
    logger,
    sseHeartbeatMs: options.sseHeartbeatMs ?? 15_000,
  });

  const router = createUpdateRouter({
    registrationConfig: {
      registrationPassword: config.registrationPassword,
      registrationPasswordHash: config.registrationPasswordHash,
    },
    adminUserId: config.adminUserId,
    dataDir: config.dataDir,
    passwordEntryTtlMs: options.passwordEntryTtlMs,
    startedAtMs,
    repos,
    telegram,
    events,
    logger,
    extension,
    tasks,
    flows,
    hubHelpers: createInProcessHubHelpers(() => runtime),
    consumeCallbackAnswered: bridge.consumeCallbackAnswered,
  });

  const poller = createTelegramPoller({
    telegram,
    repos,
    onUpdate: router.handleUpdate,
    logger,
    pollTimeoutSeconds: options.pollTimeoutSeconds ?? 30,
    onStateChange: () => {
      events.emit("status.changed", buildStatusSnapshot(runtime));
    },
  });

  const sweeper = createPromptSweeper({
    repos,
    events,
    logger,
    intervalMs: options.sweeperIntervalMs ?? 1000,
    onExpiredTelegramCleanup: async (prompt) => {
      await router.markPromptClosedOnTelegram(
        prompt,
        TG_PROMPT_FOOTERS.expiredWithIcon
      );
    },
  });

  const closeBox: { fn?: () => Promise<void> } = {};
  let closePromise: Promise<void> | null = null;
  const closedAc = new AbortController();
  const waitClosed = async (): Promise<void> => {
    await once(closedAc.signal, "abort");
  };
  const closedPromise: Promise<void> = waitClosed();

  const handleRequestSafe = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> => {
    try {
      await dispatchAuthenticatedRequest(runtime, req, res, url);
    } catch (error) {
      if (error instanceof PulsegramError) {
        let status = 502;
        if (error.message === STATIC_EXTENSION_CONFLICT_MESSAGE) {
          status = 409;
        } else if (
          error.code === "VALIDATION_ERROR" ||
          error.code === "CONFIG_ERROR"
        ) {
          status = 400;
        } else if (error.code === "AUTH_ERROR") {
          status = 403;
        }
        sendError(res, status, error.code, error.message);
        return;
      }
      if (error instanceof ZodError) {
        sendError(res, 400, "VALIDATION_ERROR", error.message);
        return;
      }
      logger.error("Unhandled HTTP error in hub server", {
        path: url.pathname,
        error: error instanceof Error ? error.message : String(error),
      });
      sendError(res, 500, "INTERNAL_ERROR", "Internal server error");
    }
  };

  const runShutdownSafe = async (): Promise<void> => {
    try {
      await closeBox.fn?.();
    } catch (error) {
      logger.error("Error during hub shutdown", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const runtime: HubRuntime = {
    config,
    hubSecret,
    startedAtMs,
    database,
    repos,
    telegram,
    events,
    router,
    flows,
    bridge,
    poller,
    sweeper,
    logger,
    sseHeartbeatMs: options.sseHeartbeatMs ?? 15_000,
    triggerShutdown: () => {
      void runShutdownSafe();
    },
  };

  const baseOrigin = `http://${formatHostForUrl(config.hubHost)}`;
  const inFlightRequests = new Set<Promise<void>>();

  const server = createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", baseOrigin);
    } catch {
      sendError(res, 400, "VALIDATION_ERROR", "Malformed request URL");
      return;
    }

    if (url.pathname === "/v1/health" && (req.method ?? "GET") === "GET") {
      sendJson(res, 200, {
        ok: true,
        version: PULSEGRAM_VERSION,
        uptimeMs: Date.now() - startedAtMs,
        pid: process.pid,
      });
      return;
    }

    if (!verifyBearerToken(req.headers.authorization, hubSecret)) {
      sendError(res, 401, "AUTH_ERROR", "Unauthorized");
      return;
    }

    const requestPromise = handleRequestSafe(req, res, url);
    if (!isSseRequestPath(url.pathname)) {
      inFlightRequests.add(requestPromise);
      void requestPromise.finally(() => {
        inFlightRequests.delete(requestPromise);
      });
    }
  });

  const close = async (): Promise<void> => {
    if (closePromise !== null) {
      await closePromise;
      return;
    }
    closePromise = (async () => {
      try {
        sweeper.stop();
        await poller.stop();
        bridge.close();
        await tasks.drainAll();
        events.clear();
        if (server.listening) {
          const serverClosed = once(server, "close");
          server.close();
          if (inFlightRequests.size > 0) {
            const drainAc = new AbortController();
            try {
              await Promise.race([
                Promise.allSettled(inFlightRequests),
                abortableSleep(3000, drainAc.signal),
              ]);
            } finally {
              drainAc.abort();
            }
          }
          server.closeAllConnections();
          await serverClosed;
        }
        database.close();
        removeDaemonPid(config.dataDir);
      } finally {
        closedAc.abort();
      }
    })();
    await closePromise;
  };
  closeBox.fn = close;

  const listenPort = options.listenPort ?? config.hubPort;
  try {
    server.listen(listenPort, config.hubHost);
    await once(server, "listening");
  } catch (error) {
    database.close();
    throw error;
  }

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    await close();
    throw new Error("Hub server failed to bind TCP port");
  }

  const boundPort = addr.port;
  writeDaemonPid(config.dataDir, process.pid);
  sweeper.start();
  if (options.startPoller !== false) {
    void syncDefaultBotCommands(telegram, logger, extension);
    poller.start();
  }

  return {
    host: config.hubHost,
    port: boundPort,
    hubUrl: `http://${formatHostForUrl(config.hubHost)}:${String(boundPort)}`,
    hubSecret,
    database,
    repos,
    events,
    poller,
    sweeper,
    closed: closedPromise,
    close,
  };
};
