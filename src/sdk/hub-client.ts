import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { InlineButtonSpec } from "../bot/buttons.js";
import { readHubSecretIfExists } from "../core/config.js";
import {
  createAuthError,
  createHubUnavailableError,
  createValidationError,
  PulsegramError,
} from "../core/errors.js";
import type { PulsegramErrorCode } from "../core/errors.js";
import { redactSecrets } from "../core/logger.js";
import type {
  AlertLevel,
  MessageRecord,
  OversizeMode,
  PromptButton,
  PromptRecord,
  ReceiverRecord,
  ReceiverTarget,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import type { Unsubscribe } from "../hub/events.js";
import type { HubHealthResponse } from "../hub/lifecycle.js";
import { TELEGRAM_MAX_UPLOAD_BYTES } from "../telegram/client.js";
import type {
  BroadcastItemResult,
  CancelAllPromptsResult,
  DeleteOptions,
  DownloadedFile,
  EditOptions,
  GetMessagesOptions,
  HubStatusResponse,
  ListPromptsOptions,
  RemoveReceiverResponse,
  SdkFileInput,
  SubscribeHandlers,
} from "./types.js";

const MAX_SINGLE_WAIT_CHUNK_MS = 250_000;

const HubErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const HealthResponseSchema = z.object({
  ok: z.boolean(),
  version: z.string(),
  uptimeMs: z.number(),
  pid: z.number(),
});

const StatusResponseSchema = z.object({
  ok: z.boolean(),
  polling: z.boolean(),
  conflict: z.boolean(),
  lastError: z.string().nullable(),
  lastUpdateId: z.number().nullable(),
  pendingPrompts: z.number(),
  receiverCount: z.number(),
  uptimeMs: z.number(),
  version: z.string(),
});

const StatusSnapshotSchema = z.object({
  polling: z.boolean(),
  conflict: z.boolean(),
  lastError: z.string().nullable(),
  lastUpdateId: z.number().nullable(),
  pendingPrompts: z.number(),
  receiverCount: z.number(),
});

const ReceiverRecordSchema = z.object({
  userId: z.number(),
  username: z.string().nullable(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  registeredAt: z.number(),
  mutedUntil: z.number().nullable(),
});

const ReceiverRemovedEventSchema = z.object({
  userId: z.number(),
});

const ReceiversListSchema = z.object({
  receivers: z.array(ReceiverRecordSchema),
});

const RemoveReceiverResultSchema = z.object({
  removed: z.boolean(),
  receiver: ReceiverRecordSchema,
});

const AttachmentSchema = z.object({
  fileId: z.string(),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().optional(),
  type: z.enum(["photo", "document", "audio", "voice", "video", "other"]),
});

const AlertLevelSchema = z.enum([
  "info",
  "success",
  "warn",
  "error",
  "critical",
]);

const MessageRecordSchema = z.object({
  id: z.string(),
  direction: z.enum(["outbound", "inbound"]),
  telegramMessageId: z.number().nullable(),
  chatId: z.number(),
  replyToMessageId: z.number().nullable(),
  text: z.string().nullable(),
  parseMode: z.string().nullable(),
  severity: AlertLevelSchema.nullable(),
  source: z.string().nullable(),
  title: z.string().nullable(),
  fields: z.record(z.string(), z.string()).nullable(),
  attachments: z.array(AttachmentSchema).nullable(),
  promptId: z.string().nullable(),
  silent: z.boolean(),
  suppressedCount: z.number(),
  createdAt: z.number(),
});

const PromptButtonSchema = z.object({
  label: z.string(),
  value: z.string(),
});

const PromptRecordSchema = z.object({
  id: z.string(),
  shortId: z.string(),
  telegramMessageId: z.number().nullable(),
  chatId: z.number(),
  status: z.enum(["pending", "answered", "timed_out", "cancelled"]),
  text: z.string(),
  source: z.string().nullable(),
  options: z.array(PromptButtonSchema).nullable(),
  allowUnreplied: z.boolean(),
  correlationId: z.string().nullable(),
  answerText: z.string().nullable(),
  answerValue: z.string().nullable(),
  answerSource: z.enum(["button", "reply", "unreplied"]).nullable(),
  answerMessageId: z.number().nullable(),
  answeredAt: z.number().nullable(),
  expiresAt: z.number().nullable(),
  editOnClose: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const SendResultSchema = z.object({
  chatId: z.number(),
  messageId: z.string().nullable(),
  telegramMessageId: z.number().nullable(),
  suppressed: z.boolean(),
  suppressedCount: z.number(),
  muted: z.boolean(),
  promptId: z.string().nullable(),
  shortId: z.string().nullable(),
});

const BroadcastItemResultSchema = z.object({
  chatId: z.number(),
  messageId: z.string().nullable(),
  telegramMessageId: z.number().nullable(),
  suppressed: z.boolean(),
  suppressedCount: z.number(),
  muted: z.boolean(),
  promptId: z.string().nullable(),
  shortId: z.string().nullable(),
  error: z.string().optional(),
});

const BroadcastResultSchema = z.object({
  results: z.array(BroadcastItemResultSchema),
  total: z.number(),
  deliveredCount: z.number(),
  mutedCount: z.number(),
  suppressedCount: z.number(),
  failedCount: z.number(),
});

const CreatePromptResultSchema = z.object({
  chatId: z.number(),
  promptId: z.string(),
  shortId: z.string(),
  telegramMessageId: z.number().nullable(),
  expiresAt: z.number().nullable(),
});

const WaitPromptResultSchema = z.object({
  status: z.enum(["pending", "answered", "timed_out", "cancelled"]),
  timedOutWait: z.boolean(),
  prompt: PromptRecordSchema,
});

const WaitMessageResultSchema = z.object({
  status: z.enum(["replied", "timed_out"]),
  replies: z.array(MessageRecordSchema),
});

const MessagesListSchema = z.object({
  messages: z.array(MessageRecordSchema),
});

const RepliesListSchema = z.object({
  replies: z.array(MessageRecordSchema),
});

const PromptsListSchema = z.object({
  prompts: z.array(PromptRecordSchema),
});

const SinglePromptSchema = z.object({
  prompt: PromptRecordSchema,
});

const CancelPromptResultSchema = z.object({
  cancelled: z.boolean(),
  prompt: PromptRecordSchema,
});

const CancelAllResultSchema = z.object({
  cancelledCount: z.number(),
  prompts: z.array(PromptRecordSchema),
});

export type HubSendResult = z.infer<typeof SendResultSchema>;
export interface HubBroadcastResult {
  readonly results: readonly BroadcastItemResult[];
  readonly total: number;
  readonly deliveredCount: number;
  readonly mutedCount: number;
  readonly suppressedCount: number;
  readonly failedCount: number;
}
export type HubCreatePromptResult = z.infer<typeof CreatePromptResultSchema>;
export type HubWaitPromptResult = z.infer<typeof WaitPromptResultSchema>;
export type HubWaitMessageResult = z.infer<typeof WaitMessageResultSchema>;

export interface HubSendMessagePayload {
  readonly to?: ReceiverTarget | readonly ReceiverTarget[] | undefined;
  readonly all?: boolean | undefined;
  readonly text: string;
  readonly level?: AlertLevel | undefined;
  readonly title?: string | undefined;
  readonly source?: string | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly silent?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly dedupeKey?: string | undefined;
  readonly cooldownMs?: number | undefined;
  readonly buttons?: readonly PromptButton[] | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly oversizeMode?: OversizeMode | undefined;
  readonly oversizeFilename?: string | undefined;
  readonly replyToMessageId?: number | undefined;
}

export interface HubSendFilePayload {
  readonly to?: ReceiverTarget | readonly ReceiverTarget[] | undefined;
  readonly all?: boolean | undefined;
  readonly kind?: "photo" | "document" | undefined;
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
}

export interface HubCreatePromptPayload {
  readonly to: ReceiverTarget;
  readonly text: string;
  readonly source?: string | undefined;
  readonly buttons?: readonly PromptButton[] | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly correlationId?: string | undefined;
  readonly silent?: boolean | undefined;
}

const mapErrorCode = (rawCode: string, status: number): PulsegramErrorCode => {
  switch (rawCode) {
    case "AUTH_ERROR": {
      return "AUTH_ERROR";
    }
    case "CONFIG_ERROR": {
      return "CONFIG_ERROR";
    }
    case "HUB_UNAVAILABLE": {
      return "HUB_UNAVAILABLE";
    }
    case "TELEGRAM_CONFLICT": {
      return "TELEGRAM_CONFLICT";
    }
    case "TELEGRAM_RATE_LIMIT": {
      return "TELEGRAM_RATE_LIMIT";
    }
    case "TIMEOUT": {
      return "TIMEOUT";
    }
    case "VALIDATION_ERROR": {
      return "VALIDATION_ERROR";
    }
    default: {
      if (status === 401 || status === 403) {
        return "AUTH_ERROR";
      }
      if (status === 400 || status === 404) {
        return "VALIDATION_ERROR";
      }
      return "TELEGRAM_API_ERROR";
    }
  }
};

const createAbortError = (): Error => {
  const abortErr = new Error("Aborted");
  abortErr.name = "AbortError";
  return abortErr;
};

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && error.name === "AbortError";

const normalizeFileInput = (
  file: SdkFileInput
):
  | {
      readonly path: string;
      readonly filename?: string | undefined;
      readonly mimeType?: string | undefined;
    }
  | {
      readonly buffer: Buffer;
      readonly filename: string;
      readonly mimeType?: string | undefined;
    } => (typeof file === "string" ? { path: file } : file);

const appendOptionalFormField = (
  form: FormData,
  key: string,
  value: string | number | boolean | undefined
): void => {
  if (value !== undefined) {
    form.append(key, String(value));
  }
};

const buildMultipartFileForm = async (
  file:
    | {
        readonly path: string;
        readonly filename?: string | undefined;
        readonly mimeType?: string | undefined;
      }
    | {
        readonly buffer: Buffer;
        readonly filename: string;
        readonly mimeType?: string | undefined;
      },
  opts: HubSendFilePayload
): Promise<FormData> => {
  let data: Buffer;
  if ("buffer" in file) {
    if (file.buffer.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File exceeds Telegram's 50MB upload limit (${String(file.buffer.byteLength)} bytes)`
      );
    }
    data = file.buffer;
  } else {
    const info = await stat(file.path);
    if (!info.isFile()) {
      throw createValidationError(`Path is not a regular file: ${file.path}`);
    }
    if (info.size > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File exceeds Telegram's 50MB upload limit (${String(info.size)} bytes)`
      );
    }
    data = await readFile(file.path);
  }

  const form = new FormData();
  const filename =
    file.filename ??
    ("path" in file ? path.basename(file.path) : "attachment.bin");
  const mimeType = file.mimeType ?? "application/octet-stream";

  const bytes = new Uint8Array(new ArrayBuffer(data.byteLength));
  bytes.set(data);
  form.append("file", new Blob([bytes], { type: mimeType }), filename);

  if (opts.to !== undefined) {
    form.append(
      "to",
      Array.isArray(opts.to) ? JSON.stringify(opts.to) : String(opts.to)
    );
  }
  appendOptionalFormField(form, "all", opts.all);
  appendOptionalFormField(form, "kind", opts.kind ?? "document");
  appendOptionalFormField(form, "filename", filename);
  appendOptionalFormField(form, "mimeType", mimeType);
  appendOptionalFormField(form, "caption", opts.caption);
  appendOptionalFormField(form, "level", opts.level);
  appendOptionalFormField(form, "source", opts.source);
  appendOptionalFormField(form, "silent", opts.silent);
  appendOptionalFormField(form, "force", opts.force);
  appendOptionalFormField(form, "dedupeKey", opts.dedupeKey);
  appendOptionalFormField(form, "cooldownMs", opts.cooldownMs);
  appendOptionalFormField(form, "ttlMs", opts.ttlMs);
  appendOptionalFormField(form, "allowUnreplied", opts.allowUnreplied);
  appendOptionalFormField(form, "editOnClose", opts.editOnClose);
  appendOptionalFormField(form, "replyToMessageId", opts.replyToMessageId);
  if (opts.buttons !== undefined && opts.buttons.length > 0) {
    form.append("buttons", JSON.stringify(opts.buttons));
  }
  if (opts.inlineButtons !== undefined) {
    form.append("inlineButtons", JSON.stringify(opts.inlineButtons));
  }
  return form;
};

const dispatchSseEvent = (
  eventName: string,
  dataStr: string,
  handlers: SubscribeHandlers
): void => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataStr) as unknown;
  } catch {
    return;
  }

  if (
    eventName === "prompt.updated" &&
    handlers.onPromptUpdated !== undefined
  ) {
    const res = PromptRecordSchema.safeParse(parsed);
    if (res.success) {
      handlers.onPromptUpdated(res.data);
    }
    return;
  }
  if (
    eventName === "message.received" &&
    handlers.onMessageReceived !== undefined
  ) {
    const res = MessageRecordSchema.safeParse(parsed);
    if (res.success) {
      handlers.onMessageReceived(res.data);
    }
    return;
  }
  if (
    eventName === "status.changed" &&
    handlers.onStatusChanged !== undefined
  ) {
    const res = StatusSnapshotSchema.safeParse(parsed);
    if (res.success) {
      handlers.onStatusChanged(res.data);
    }
    return;
  }
  if (
    eventName === "receiver.registered" &&
    handlers.onReceiverRegistered !== undefined
  ) {
    const res = ReceiverRecordSchema.safeParse(parsed);
    if (res.success) {
      handlers.onReceiverRegistered(res.data);
    }
    return;
  }
  if (
    eventName === "receiver.removed" &&
    handlers.onReceiverRemoved !== undefined
  ) {
    const res = ReceiverRemovedEventSchema.safeParse(parsed);
    if (res.success) {
      handlers.onReceiverRemoved(res.data);
    }
  }
};

const processSseFrame = (frame: string, handlers: SubscribeHandlers): void => {
  let eventName = "message";
  const dataLines: string[] = [];

  for (const rawLine of frame.split(/\r?\n/u)) {
    if (rawLine.length === 0 || rawLine.startsWith(":")) {
      continue;
    }
    if (rawLine.startsWith("event:")) {
      eventName = rawLine.slice("event:".length).trim();
    } else if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice("data:".length).trimStart());
    }
  }

  if (dataLines.length > 0) {
    dispatchSseEvent(eventName, dataLines.join("\n"), handlers);
  }
};

export interface HubHttpClient {
  readonly health: () => Promise<HubHealthResponse>;
  readonly status: () => Promise<HubStatusResponse>;
  readonly sendMessage: (body: HubSendMessagePayload) => Promise<HubSendResult>;
  readonly broadcastMessage: (
    body: HubSendMessagePayload
  ) => Promise<HubBroadcastResult>;
  readonly sendFile: (
    file: SdkFileInput,
    opts: HubSendFilePayload
  ) => Promise<HubSendResult>;
  readonly broadcastFile: (
    file: SdkFileInput,
    opts: HubSendFilePayload
  ) => Promise<HubBroadcastResult>;
  readonly editMessage: (
    tgId: number,
    text: string,
    opts: EditOptions
  ) => Promise<void>;
  readonly deleteMessage: (tgId: number, opts: DeleteOptions) => Promise<void>;
  readonly listMessages: (
    filter?: GetMessagesOptions
  ) => Promise<MessageRecord[]>;
  readonly getReplies: (
    tgId: number,
    opts?: {
      readonly to?: ReceiverTarget | undefined;
      readonly allowUnreplied?: boolean | undefined;
    }
  ) => Promise<MessageRecord[]>;
  readonly waitMessage: (
    tgId: number,
    opts?: {
      readonly to?: ReceiverTarget | undefined;
      readonly timeoutMs?: number | undefined;
      readonly allowUnreplied?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ) => Promise<HubWaitMessageResult>;
  readonly createPrompt: (
    body: HubCreatePromptPayload
  ) => Promise<HubCreatePromptResult>;
  readonly listPrompts: (
    filter?: ListPromptsOptions
  ) => Promise<PromptRecord[]>;
  readonly getPrompt: (id: string) => Promise<PromptRecord>;
  readonly waitPrompt: (
    id: string,
    opts?: {
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ) => Promise<HubWaitPromptResult>;
  readonly cancelPrompt: (id: string) => Promise<PromptRecord>;
  readonly cancelAllPrompts: (opts?: {
    readonly to?: ReceiverTarget | undefined;
  }) => Promise<CancelAllPromptsResult>;
  readonly listReceivers: () => Promise<ReceiverRecord[]>;
  readonly removeReceiver: (
    target: ReceiverTarget
  ) => Promise<RemoveReceiverResponse>;
  readonly downloadFile: (fileId: string) => Promise<DownloadedFile>;
  readonly subscribe: (
    handlers: SubscribeHandlers,
    signal?: AbortSignal
  ) => Unsubscribe;
}

export const createHubHttpClient = (
  config: ResolvedPulsegramConfig
): HubHttpClient => {
  const baseUrl = config.hubUrl.replace(/\/+$/u, "");

  const resolveSecret = (): string | undefined =>
    config.hubSecret ?? readHubSecretIfExists(config.dataDir);

  const getSecrets = (): string[] => {
    const secrets: string[] = [];
    if (config.botToken.length > 0) {
      secrets.push(config.botToken);
    }
    if (
      config.registrationPassword !== undefined &&
      config.registrationPassword.length > 0
    ) {
      secrets.push(config.registrationPassword);
    }
    const secret = resolveSecret();
    if (secret !== undefined && secret.length > 0) {
      secrets.push(secret);
    }
    return secrets;
  };

  const redact = (msg: string): string => redactSecrets(msg, getSecrets());

  const requestRaw = async (
    route: string,
    init: RequestInit = {},
    authenticated = true
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (authenticated) {
      const secret = resolveSecret();
      if (secret === undefined || secret.length === 0) {
        throw createAuthError(
          `Missing hub secret for ${baseUrl}. Ensure the hub daemon is running or set PULSEGRAM_HUB_SECRET.`
        );
      }
      headers.set("authorization", `Bearer ${secret}`);
    }

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${route}`, { ...init, headers });
    } catch (error) {
      if (isAbortError(error) || init.signal?.aborted === true) {
        throw error;
      }
      throw createHubUnavailableError(
        redact(`Pulsegram hub at ${baseUrl} is unreachable`),
        { cause: error }
      );
    }

    if (!response.ok) {
      let code: PulsegramErrorCode = mapErrorCode("", response.status);
      let message = `Hub request failed with HTTP ${String(response.status)}`;
      try {
        const raw: unknown = await response.json();
        const parsedErr = HubErrorBodySchema.safeParse(raw);
        if (parsedErr.success) {
          const { code: rawCode, message: rawMessage } = parsedErr.data.error;
          code = mapErrorCode(rawCode, response.status);
          message = rawMessage;
        }
      } catch {
        // Keep HTTP fallback message
      }
      throw new PulsegramError(code, redact(message));
    }

    return response;
  };

  const requestJson = async <S extends z.ZodType>(
    route: string,
    schema: S,
    init: RequestInit = {},
    authenticated = true
  ): Promise<z.infer<S>> => {
    const res = await requestRaw(route, init, authenticated);
    const raw: unknown = await res.json();
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw createValidationError(
        `Unexpected hub response for ${route}: ${parsed.error.message}`
      );
    }
    return parsed.data;
  };

  const postJson = async <S extends z.ZodType>(
    route: string,
    body: unknown,
    schema: S
  ): Promise<z.infer<S>> =>
    await requestJson(route, schema, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const waitMessage: HubHttpClient["waitMessage"] = async (tgId, opts = {}) => {
    const totalTimeoutMs = Math.max(50, opts.timeoutMs ?? 30_000);
    const allowUnreplied = opts.allowUnreplied ?? true;
    const deadline = Date.now() + totalTimeoutMs;

    const loop = async (): Promise<HubWaitMessageResult> => {
      if (opts.signal?.aborted === true) {
        throw createAbortError();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { status: "timed_out", replies: [] };
      }
      const chunkMs = Math.min(
        MAX_SINGLE_WAIT_CHUNK_MS,
        Math.max(50, remaining)
      );
      const qs = new URLSearchParams({
        timeoutMs: String(chunkMs),
        allowUnreplied: String(allowUnreplied),
      });
      if (opts.to !== undefined) {
        qs.set("to", String(opts.to));
      }
      const result = await requestJson(
        `/v1/messages/${String(tgId)}/wait?${qs.toString()}`,
        WaitMessageResultSchema,
        { method: "GET", signal: opts.signal ?? null }
      );
      if (result.status === "replied" || Date.now() >= deadline) {
        return result;
      }
      return await loop();
    };

    return await loop();
  };

  const waitPrompt: HubHttpClient["waitPrompt"] = async (id, opts = {}) => {
    const totalTimeoutMs = Math.max(50, opts.timeoutMs ?? 60_000);
    const deadline = Date.now() + totalTimeoutMs;

    const loop = async (
      lastResult: HubWaitPromptResult | null
    ): Promise<HubWaitPromptResult> => {
      if (opts.signal?.aborted === true) {
        throw createAbortError();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0 && lastResult !== null) {
        return lastResult;
      }
      const chunkMs = Math.min(
        MAX_SINGLE_WAIT_CHUNK_MS,
        Math.max(50, remaining)
      );
      const qs = new URLSearchParams({ timeoutMs: String(chunkMs) });
      const result = await requestJson(
        `/v1/prompts/${encodeURIComponent(id)}/wait?${qs.toString()}`,
        WaitPromptResultSchema,
        { method: "GET", signal: opts.signal ?? null }
      );
      if (result.status !== "pending" || Date.now() >= deadline) {
        return result;
      }
      return await loop(result);
    };

    return await loop(null);
  };

  const subscribe: HubHttpClient["subscribe"] = (handlers, externalSignal) => {
    const controller = new AbortController();
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal?.aborted === true) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal?.addEventListener("abort", onExternalAbort, {
        once: true,
      });
    }

    const consumeStream = async (): Promise<void> => {
      try {
        const res = await requestRaw("/v1/events", {
          method: "GET",
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        const reader = res.body?.getReader();
        if (reader === undefined) {
          return;
        }
        const decoder = new TextDecoder();
        let buffer = "";

        const readNext = async (): Promise<void> => {
          if (controller.signal.aborted) {
            return;
          }
          const chunk = await reader.read();
          if (chunk.done) {
            return;
          }
          if (chunk.value instanceof Uint8Array) {
            buffer += decoder.decode(chunk.value, { stream: true });
            const frames = buffer.split(/\r?\n\r?\n/u);
            buffer = frames.pop() ?? "";
            for (const frame of frames) {
              processSseFrame(frame, handlers);
            }
          }
          await readNext();
        };

        await readNext();
      } catch (error) {
        if (!controller.signal.aborted && !isAbortError(error)) {
          handlers.onError?.(
            error instanceof Error ? error : new Error(String(error))
          );
        }
      }
    };

    void consumeStream();

    return () => {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      controller.abort();
    };
  };

  return {
    health: async () =>
      await requestJson("/v1/health", HealthResponseSchema, {}, false),

    status: async () => await requestJson("/v1/status", StatusResponseSchema),

    sendMessage: async (body) =>
      await postJson("/v1/messages", body, SendResultSchema),

    broadcastMessage: async (body) =>
      await postJson("/v1/messages", body, BroadcastResultSchema),

    sendFile: async (fileInput, opts) => {
      const normalized = normalizeFileInput(fileInput);
      if (config.isLocalHub && "path" in normalized) {
        return await postJson(
          "/v1/messages/file",
          {
            to: opts.to,
            all: opts.all,
            filePath: path.resolve(normalized.path),
            kind: opts.kind ?? "document",
            filename: normalized.filename,
            mimeType: normalized.mimeType,
            caption: opts.caption,
            level: opts.level,
            source: opts.source,
            silent: opts.silent,
            force: opts.force,
            dedupeKey: opts.dedupeKey,
            cooldownMs: opts.cooldownMs,
            buttons: opts.buttons,
            inlineButtons: opts.inlineButtons,
            ttlMs: opts.ttlMs,
            allowUnreplied: opts.allowUnreplied,
            editOnClose: opts.editOnClose,
            replyToMessageId: opts.replyToMessageId,
          },
          SendResultSchema
        );
      }

      const form = await buildMultipartFileForm(normalized, opts);
      return await requestJson("/v1/messages/file", SendResultSchema, {
        method: "POST",
        body: form,
      });
    },

    broadcastFile: async (fileInput, opts) => {
      const normalized = normalizeFileInput(fileInput);
      if (config.isLocalHub && "path" in normalized) {
        return await postJson(
          "/v1/messages/file",
          {
            to: opts.to,
            all: opts.all,
            filePath: path.resolve(normalized.path),
            kind: opts.kind ?? "document",
            filename: normalized.filename,
            mimeType: normalized.mimeType,
            caption: opts.caption,
            level: opts.level,
            source: opts.source,
            silent: opts.silent,
            force: opts.force,
            dedupeKey: opts.dedupeKey,
            cooldownMs: opts.cooldownMs,
            buttons: opts.buttons,
            inlineButtons: opts.inlineButtons,
            ttlMs: opts.ttlMs,
            allowUnreplied: opts.allowUnreplied,
            editOnClose: opts.editOnClose,
            replyToMessageId: opts.replyToMessageId,
          },
          BroadcastResultSchema
        );
      }

      const form = await buildMultipartFileForm(normalized, opts);
      return await requestJson("/v1/messages/file", BroadcastResultSchema, {
        method: "POST",
        body: form,
      });
    },

    editMessage: async (tgId, text, opts) => {
      await requestRaw(`/v1/messages/${String(tgId)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: opts.to,
          text,
          parseMode: opts.parseMode,
          inlineButtons: opts.inlineButtons,
        }),
      });
    },

    deleteMessage: async (tgId, opts) => {
      const qs = new URLSearchParams({ to: String(opts.to) });
      await requestRaw(`/v1/messages/${String(tgId)}?${qs.toString()}`, {
        method: "DELETE",
      });
    },

    listMessages: async (filter = {}) => {
      const qs = new URLSearchParams();
      if (filter.to !== undefined) {
        qs.set("to", String(filter.to));
      }
      if (filter.direction !== undefined) {
        qs.set("direction", filter.direction);
      }
      if (filter.limit !== undefined) {
        qs.set("limit", String(filter.limit));
      }
      if (filter.sinceMs !== undefined) {
        qs.set("since", String(filter.sinceMs));
      }
      const query = qs.toString();
      const route = query.length > 0 ? `/v1/messages?${query}` : "/v1/messages";
      const data = await requestJson(route, MessagesListSchema);
      return data.messages;
    },

    getReplies: async (tgId, opts = {}) => {
      const qs = new URLSearchParams({
        allowUnreplied: String(opts.allowUnreplied ?? true),
      });
      if (opts.to !== undefined) {
        qs.set("to", String(opts.to));
      }
      const data = await requestJson(
        `/v1/messages/${String(tgId)}/replies?${qs.toString()}`,
        RepliesListSchema
      );
      return data.replies;
    },

    waitMessage,

    createPrompt: async (body) =>
      await postJson("/v1/prompts", body, CreatePromptResultSchema),

    listPrompts: async (filter = {}) => {
      const qs = new URLSearchParams();
      if (filter.to !== undefined) {
        qs.set("to", String(filter.to));
      }
      if (filter.status !== undefined) {
        qs.set("status", filter.status);
      }
      if (filter.limit !== undefined) {
        qs.set("limit", String(filter.limit));
      }
      const query = qs.toString();
      const route = query.length > 0 ? `/v1/prompts?${query}` : "/v1/prompts";
      const data = await requestJson(route, PromptsListSchema);
      return data.prompts;
    },

    getPrompt: async (id) => {
      const data = await requestJson(
        `/v1/prompts/${encodeURIComponent(id)}`,
        SinglePromptSchema
      );
      return data.prompt;
    },

    waitPrompt,

    cancelPrompt: async (id) => {
      const data = await postJson(
        `/v1/prompts/${encodeURIComponent(id)}/cancel`,
        {},
        CancelPromptResultSchema
      );
      return data.prompt;
    },

    cancelAllPrompts: async (opts) => {
      const qs = new URLSearchParams();
      if (opts?.to !== undefined) {
        qs.set("to", String(opts.to));
      }
      const query = qs.toString();
      const route =
        query.length > 0
          ? `/v1/prompts/cancel-all?${query}`
          : "/v1/prompts/cancel-all";
      return await postJson(route, {}, CancelAllResultSchema);
    },

    listReceivers: async () => {
      const data = await requestJson("/v1/receivers", ReceiversListSchema);
      return data.receivers;
    },

    removeReceiver: async (target) =>
      await requestJson(
        `/v1/receivers/${encodeURIComponent(String(target))}`,
        RemoveReceiverResultSchema,
        { method: "DELETE" }
      ),

    downloadFile: async (fileId) => {
      const res = await requestRaw(`/v1/files/${encodeURIComponent(fileId)}`, {
        method: "GET",
      });
      const data = Buffer.from(await res.arrayBuffer());
      const filePath = res.headers.get("x-pulsegram-file-path") ?? "";
      return { data, filePath };
    },

    subscribe,
  };
};
