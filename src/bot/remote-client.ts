import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { readHubSecretIfExists, resolveConfig } from "../core/config.js";
import {
  createAuthError,
  createHubUnavailableError,
  createValidationError,
  PulsegramError,
} from "../core/errors.js";
import { createLogger } from "../core/logger.js";
import type { Logger } from "../core/logger.js";
import { matchesReply } from "../core/matchers.js";
import type { AskResult, PulsegramConfigInput } from "../core/types.js";
import type {
  PulsegramClient,
  PulsegramClientConfig,
  SdkFileInput,
} from "../sdk/types.js";
import { TELEGRAM_MAX_UPLOAD_BYTES } from "../telegram/client.js";
import { abortableSleep } from "../telegram/retry.js";
import { runWithMiddleware } from "./context.js";
import { serializeBotManifest } from "./remote-protocol.js";
import type {
  BotStageName,
  RemoteBotManifest,
  RemoteInvocationAbortEvent,
  RemoteInvocationRequest,
  RemoteInvocationResultPayload,
  RemoteStagePayload,
} from "./remote-protocol.js";
import type {
  BotAskOptions,
  BotCallbackContext,
  BotCommandContext,
  BotContext,
  BotExtension,
  BotLeaveContext,
  BotMessageContext,
  BotRegistrationContext,
  BotReplyFileOptions,
  BotStartContext,
  BotUserState,
  BotVisibilityContext,
  StageHookConfig,
} from "./types.js";
import { validateBotExtension } from "./validate.js";

const DEFAULT_ASK_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_REPROMPTS = 2;
const MIN_REPROMPT_REMAINING_MS = 500;
const MAX_SINGLE_WAIT_CHUNK_MS = 250_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

export interface ConnectBotOptions {
  readonly hubUrl?: string | undefined;
  readonly hubSecret?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly reconnect?: boolean | undefined;
  readonly reconnectBaseDelayMs?: number | undefined;
  readonly reconnectMaxDelayMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly onDisconnect?: ((error?: Error) => void) | undefined;
  readonly onReconnect?: (() => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
  readonly logger?: Logger | undefined;
}

export interface ConnectRemoteBotInternalOptions extends ConnectBotOptions {
  readonly existingClient?: PulsegramClient | undefined;
  readonly createHubClient?:
    | ((config: PulsegramClientConfig) => PulsegramClient)
    | undefined;
  readonly configInput?: PulsegramConfigInput | undefined;
}

type ResolvableBotInput =
  | BotExtension
  | { readonly toExtension: () => BotExtension };

const resolveBotInput = (input: ResolvableBotInput): BotExtension =>
  "toExtension" in input ? input.toExtension() : input;

export interface ConnectedBot {
  readonly sessionId: () => string | null;
  readonly isConnected: () => boolean;
  readonly client: PulsegramClient;
  readonly closed: Promise<void>;
  readonly disconnect: () => Promise<void>;
}

const VALID_INVOCATION_KINDS = new Set([
  "beforeRegister",
  "beforeFinalizeRegister",
  "menuButton.handler",
  "menuButton.visibility",
  "keyboard.layout",
  "command.handler",
  "action.handler",
  "stage.message",
  "stage.handler",
  "onMessage",
]);

const isRemoteInvocationRequest = (
  value: unknown
): value is RemoteInvocationRequest =>
  isRecord(value) &&
  typeof value.invocationId === "string" &&
  typeof value.sessionId === "string" &&
  typeof value.chatId === "number" &&
  typeof value.kind === "string" &&
  VALID_INVOCATION_KINDS.has(value.kind);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

interface HubRpcTransport {
  readonly baseUrl: string;
  readonly hubSecret: string;
  readonly json: (
    method: string,
    pathname: string,
    body?: unknown,
    signal?: AbortSignal
  ) => Promise<Record<string, unknown>>;
  readonly replyFile: (
    chatId: number,
    file: SdkFileInput,
    options?: BotReplyFileOptions,
    signal?: AbortSignal
  ) => Promise<number | null>;
}

const parseErrorMessage = async (response: Response): Promise<string> => {
  try {
    const raw: unknown = await response.json();
    if (
      isRecord(raw) &&
      isRecord(raw.error) &&
      typeof raw.error.message === "string"
    ) {
      return raw.error.message;
    }
    if (isRecord(raw) && typeof raw.error === "string") {
      return raw.error;
    }
    if (isRecord(raw) && typeof raw.message === "string") {
      return raw.message;
    }
  } catch {
    // Ignore non-JSON body
  }
  return `HTTP ${String(response.status)}`;
};

class RemoteConflictError extends PulsegramError {
  readonly statusCode = 409;

  constructor(message: string) {
    super("VALIDATION_ERROR", message);
    this.name = "RemoteConflictError";
  }
}

const isNonRetryableReconnectError = (error: unknown): boolean =>
  error instanceof RemoteConflictError ||
  (error instanceof PulsegramError && error.code === "AUTH_ERROR");

const throwForHttpStatus = async (
  response: Response,
  pathname: string
): Promise<never> => {
  const message = await parseErrorMessage(response);
  if (response.status === 401 || response.status === 403) {
    throw createAuthError(`Hub auth failed on ${pathname}: ${message}`);
  }
  if (response.status === 409) {
    throw new RemoteConflictError(message);
  }
  if (response.status === 400) {
    throw createValidationError(message);
  }
  throw createHubUnavailableError(
    `Hub request ${pathname} failed (${String(response.status)}): ${message}`
  );
};

const appendFileToReplyForm = async (
  form: FormData,
  file: SdkFileInput
): Promise<void> => {
  if (typeof file === "string") {
    const resolved = path.resolve(file);
    const info = await stat(resolved);
    if (info.size > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File "${resolved}" is ${String(info.size)} bytes, exceeding Telegram's 50 MB upload limit`
      );
    }
    const data = await readFile(resolved);
    form.set("file", new Blob([data]), path.basename(resolved));
    return;
  }

  if ("path" in file) {
    const resolved = path.resolve(file.path);
    const info = await stat(resolved);
    if (info.size > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File "${resolved}" is ${String(info.size)} bytes, exceeding Telegram's 50 MB upload limit`
      );
    }
    const data = await readFile(resolved);
    form.set(
      "file",
      new Blob([data], { type: file.mimeType ?? "application/octet-stream" }),
      file.filename ?? path.basename(resolved)
    );
    return;
  }

  if (file.buffer.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
    throw createValidationError(
      `Buffer "${file.filename}" is ${String(file.buffer.byteLength)} bytes, exceeding Telegram's 50 MB upload limit`
    );
  }
  const bytes = Uint8Array.from(file.buffer);
  form.set(
    "file",
    new Blob([bytes], {
      type: file.mimeType ?? "application/octet-stream",
    }),
    file.filename
  );
};

const createHubRpcTransport = (
  hubUrl: string,
  hubSecret: string
): HubRpcTransport => {
  const baseUrl = hubUrl.replace(/\/+$/u, "");

  const json: HubRpcTransport["json"] = async (
    method,
    pathname,
    body,
    signal
  ) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${hubSecret}`,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    let response: Response;
    try {
      const init: RequestInit = { method, headers };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      if (signal !== undefined) {
        init.signal = signal;
      }
      response = await fetch(`${baseUrl}${pathname}`, init);
    } catch (error) {
      throw createHubUnavailableError(
        `Failed to reach hub at ${baseUrl}${pathname}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    if (!response.ok) {
      return await throwForHttpStatus(response, pathname);
    }
    const parsed: unknown = await response.json();
    return isRecord(parsed) ? parsed : {};
  };

  const replyFile: HubRpcTransport["replyFile"] = async (
    chatId,
    file,
    options,
    signal
  ) => {
    const form = new FormData();
    form.set("chatId", String(chatId));
    if (options?.kind !== undefined) {
      form.set("kind", options.kind);
    }
    if (options?.caption !== undefined) {
      form.set("caption", options.caption);
    }
    if (options?.silent === true) {
      form.set("silent", "true");
    }
    if (options?.replyToMessageId !== undefined) {
      form.set("replyToMessageId", String(options.replyToMessageId));
    }
    if (options?.inlineButtons !== undefined) {
      form.set("inlineButtons", JSON.stringify(options.inlineButtons));
    }

    await appendFileToReplyForm(form, file);

    const init: RequestInit = {
      method: "POST",
      headers: { authorization: `Bearer ${hubSecret}` },
      body: form,
    };
    if (signal !== undefined) {
      init.signal = signal;
    }
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/v1/bot/reply-file`, init);
    } catch (error) {
      throw createHubUnavailableError(
        `Failed to reach hub at ${baseUrl}/v1/bot/reply-file: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    if (!response.ok) {
      return await throwForHttpStatus(response, "/v1/bot/reply-file");
    }
    const parsed: unknown = await response.json();
    if (isRecord(parsed) && typeof parsed.telegramMessageId === "number") {
      return parsed.telegramMessageId;
    }
    return null;
  };

  return { baseUrl, hubSecret, json, replyFile };
};

const createRemoteUserState = (
  transport: HubRpcTransport,
  userId: number
): BotUserState => ({
  get: async (key: string): Promise<unknown> => {
    const res = await transport.json(
      "GET",
      `/v1/users/${String(userId)}/state/${encodeURIComponent(key)}`
    );
    return res.found === true ? res.value : undefined;
  },
  set: async (key: string, value: unknown): Promise<void> => {
    await transport.json(
      "PUT",
      `/v1/users/${String(userId)}/state/${encodeURIComponent(key)}`,
      { value }
    );
  },
  delete: async (key: string): Promise<boolean> => {
    const res = await transport.json(
      "DELETE",
      `/v1/users/${String(userId)}/state/${encodeURIComponent(key)}`
    );
    return res.deleted === true;
  },
  getAll: async (): Promise<Record<string, unknown>> => {
    const res = await transport.json(
      "GET",
      `/v1/users/${String(userId)}/state`
    );
    return isRecord(res.state) ? res.state : {};
  },
  clear: async (): Promise<number> => {
    const res = await transport.json(
      "DELETE",
      `/v1/users/${String(userId)}/state`
    );
    return typeof res.clearedCount === "number" ? res.clearedCount : 0;
  },
});

const parseAskResult = (raw: unknown): AskResult => {
  if (!isRecord(raw)) {
    return createImmediateCancelledResult();
  }
  const status =
    raw.status === "answered" ||
    raw.status === "timed_out" ||
    raw.status === "cancelled" ||
    raw.status === "pending"
      ? raw.status
      : "cancelled";
  const source =
    raw.source === "button" ||
    raw.source === "reply" ||
    raw.source === "unreplied"
      ? raw.source
      : null;
  return {
    status,
    promptId: typeof raw.promptId === "string" ? raw.promptId : "",
    telegramMessageId:
      typeof raw.telegramMessageId === "number" ? raw.telegramMessageId : null,
    matched: raw.matched === true,
    text: typeof raw.text === "string" ? raw.text : null,
    value: typeof raw.value === "string" ? raw.value : null,
    source,
    answerMessageId:
      typeof raw.answerMessageId === "number" ? raw.answerMessageId : null,
    answeredAt: typeof raw.answeredAt === "number" ? raw.answeredAt : null,
  };
};

const evaluateRemoteAskResult = async (
  result: AskResult,
  options: BotAskOptions | undefined
): Promise<{
  readonly matched: boolean;
  readonly validationMessage: string | undefined;
}> => {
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
  return { matched, validationMessage };
};

const finalizeRemoteAttempt = async (
  transport: HubRpcTransport,
  promptId: string,
  reason: "cancelled" | "timed_out"
): Promise<AskResult | null> => {
  try {
    const raw = await transport.json(
      "POST",
      `/v1/bot/flows/${encodeURIComponent(promptId)}/finalize`,
      { reason },
      AbortSignal.timeout(5000)
    );
    return parseAskResult(raw.result);
  } catch {
    return null;
  }
};

const waitForRemoteFlowAttempt = async (params: {
  readonly transport: HubRpcTransport;
  readonly promptId: string;
  readonly telegramMessageId: number | null;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly kind: "settled"; readonly result: AskResult }
  | { readonly kind: "finalize"; readonly reason: "cancelled" | "timed_out" }
> => {
  const { transport, promptId, deadlineMs, signal } = params;
  while (true) {
    if (signal.aborted) {
      return { kind: "finalize", reason: "cancelled" };
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return { kind: "finalize", reason: "timed_out" };
    }
    const chunkMs = Math.min(
      MAX_SINGLE_WAIT_CHUNK_MS,
      Math.max(50, remainingMs)
    );
    let waitResponse: Record<string, unknown>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- intentional sequential chunked long-poll to stay below undici's 300s headersTimeout
      waitResponse = await transport.json(
        "POST",
        `/v1/bot/flows/${encodeURIComponent(promptId)}/wait`,
        { timeoutMs: chunkMs },
        signal
      );
    } catch (error) {
      if (signal.aborted) {
        return { kind: "finalize", reason: "cancelled" };
      }
      throw error;
    }

    if (waitResponse.status === "settled") {
      return { kind: "settled", result: parseAskResult(waitResponse.result) };
    }
    if (waitResponse.status === "aborted") {
      return { kind: "finalize", reason: "cancelled" };
    }
  }
};

const buildRemoteFlowStartPayload = (
  chatId: number,
  question: string,
  options: BotAskOptions | undefined,
  remainingAtStart: number
): Record<string, unknown> => ({
  chatId,
  question,
  buttons: options?.buttons,
  ttlMs: options?.ttlMs ?? remainingAtStart,
  allowUnreplied: options?.allowUnreplied,
  editOnClose: options?.editOnClose,
  source: options?.source,
  silent: options?.silent,
  correlationId: options?.correlationId,
  sensitive: options?.sensitive,
});

const runRemoteFlowAttempt = async (params: {
  readonly transport: HubRpcTransport;
  readonly chatId: number;
  readonly question: string;
  readonly options: BotAskOptions | undefined;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}): Promise<AskResult> => {
  const { transport, chatId, question, options, deadlineMs, signal } = params;
  const remainingAtStart = deadlineMs - Date.now();
  if (remainingAtStart <= 0) {
    return { ...createImmediateCancelledResult(), status: "timed_out" };
  }

  let startResponse: Record<string, unknown>;
  try {
    startResponse = await transport.json(
      "POST",
      "/v1/bot/flows/start",
      buildRemoteFlowStartPayload(chatId, question, options, remainingAtStart),
      signal
    );
  } catch (error) {
    if (signal.aborted) {
      return createImmediateCancelledResult();
    }
    throw error;
  }

  const startedPrompt = isRecord(startResponse.prompt)
    ? startResponse.prompt
    : undefined;
  const promptId =
    startedPrompt !== undefined && typeof startedPrompt.id === "string"
      ? startedPrompt.id
      : "";
  const telegramMessageId =
    startedPrompt !== undefined &&
    typeof startedPrompt.telegramMessageId === "number"
      ? startedPrompt.telegramMessageId
      : null;

  if (promptId.length === 0) {
    return createImmediateCancelledResult();
  }

  const outcome = await waitForRemoteFlowAttempt({
    transport,
    promptId,
    telegramMessageId,
    deadlineMs,
    signal,
  });
  if (outcome.kind === "settled") {
    return outcome.result;
  }

  const finalized = await finalizeRemoteAttempt(
    transport,
    promptId,
    outcome.reason
  );
  return (
    finalized ?? {
      ...createImmediateCancelledResult(),
      status: outcome.reason,
      promptId,
      telegramMessageId,
    }
  );
};

const shouldStopRemoteAsk = (params: {
  readonly matched: boolean;
  readonly onMismatch: "resolve" | "reprompt";
  readonly attempt: number;
  readonly maxReprompts: number;
  readonly deadlineMs: number;
  readonly signal: AbortSignal;
}): boolean =>
  params.matched ||
  params.onMismatch === "resolve" ||
  params.attempt >= params.maxReprompts ||
  params.deadlineMs - Date.now() <= MIN_REPROMPT_REMAINING_MS ||
  params.signal.aborted;

const createRemoteAsk =
  (transport: HubRpcTransport, chatId: number, taskSignal: AbortSignal) =>
  async (question: string, options?: BotAskOptions): Promise<AskResult> => {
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
    const onMismatch =
      options?.onMismatch ??
      (options?.validate === undefined ? "resolve" : "reprompt");
    const maxReprompts = options?.maxReprompts ?? DEFAULT_MAX_REPROMPTS;

    try {
      let currentQuestion = question;
      for (let attempt = 0; ; attempt += 1) {
        // oxlint-disable-next-line no-await-in-loop -- intentional sequential prompt/reprompt cycle
        const result = await runRemoteFlowAttempt({
          transport,
          chatId,
          question: currentQuestion,
          options,
          deadlineMs,
          signal,
        });

        if (result.status !== "answered") {
          return result;
        }

        // oxlint-disable-next-line no-await-in-loop -- validate depends on the just-received sequential answer
        const { matched, validationMessage } = await evaluateRemoteAskResult(
          result,
          options
        );
        if (
          shouldStopRemoteAsk({
            matched,
            onMismatch,
            attempt,
            maxReprompts,
            deadlineMs,
            signal,
          })
        ) {
          return { ...result, matched };
        }

        currentQuestion =
          validationMessage ?? options?.repromptMessage ?? question;
      }
    } finally {
      cleanup();
    }
  };

const buildRemoteBaseContext = (
  req: RemoteInvocationRequest,
  transport: HubRpcTransport,
  client: PulsegramClient,
  logger: Logger,
  signal: AbortSignal
): BotContext => {
  const state = createRemoteUserState(transport, req.chatId);
  const ask = createRemoteAsk(transport, req.chatId, signal);

  return {
    chatId: req.chatId,
    user: req.user,
    receiver: req.receiver,
    isRegistered: req.isRegistered,
    isAdmin: req.isAdmin,
    signal,
    locals: {},
    state,
    logger,
    reply: async (input) => {
      const res = await transport.json("POST", "/v1/bot/reply", {
        chatId: req.chatId,
        payload: input,
      });
      return typeof res.telegramMessageId === "number"
        ? res.telegramMessageId
        : null;
    },
    replyHtml: async (html, options) => {
      const res = await transport.json("POST", "/v1/bot/reply", {
        chatId: req.chatId,
        payload: { ...options, html },
      });
      return typeof res.telegramMessageId === "number"
        ? res.telegramMessageId
        : null;
    },
    replyFile: async (file, options) =>
      await transport.replyFile(req.chatId, file, options, signal),
    editMessage: async (telegramMessageId, input) => {
      await transport.json("POST", "/v1/bot/edit", {
        chatId: req.chatId,
        telegramMessageId,
        payload: input,
      });
    },
    deleteMessage: async (telegramMessageId) => {
      await transport.json("POST", "/v1/bot/delete", {
        chatId: req.chatId,
        telegramMessageId,
      });
    },
    refreshKeyboard: async (text) => {
      const res = await transport.json("POST", "/v1/bot/refresh-keyboard", {
        chatId: req.chatId,
        text,
        user: req.user,
      });
      return typeof res.telegramMessageId === "number"
        ? res.telegramMessageId
        : null;
    },
    ask,
    send: async (text, options) => await client.send(text, options),
    broadcast: async (text, options) => await client.broadcast(text, options),
    listReceivers: async () => await client.listReceivers(),
    removeReceiver: async (target) => await client.removeReceiver(target),
    getStatus: async () => await client.getStatus(),
  };
};

const extractStageFunctions = <TCtx>(
  hook: StageHookConfig<TCtx> | undefined
): {
  readonly messageFn?: ((ctx: TCtx) => unknown) | undefined;
  readonly handlerFn?: ((ctx: TCtx) => unknown) | undefined;
} => {
  if (hook === undefined || typeof hook === "string") {
    return {};
  }
  if (typeof hook === "function") {
    return { messageFn: hook };
  }
  if (
    "text" in hook ||
    "html" in hook ||
    "inlineButtons" in hook ||
    "replyKeyboard" in hook ||
    "silent" in hook
  ) {
    return {};
  }
  return {
    messageFn:
      "message" in hook && typeof hook.message === "function"
        ? hook.message
        : undefined,
    handlerFn:
      "handler" in hook && typeof hook.handler === "function"
        ? hook.handler
        : undefined,
  };
};

const runTypedStageInvocation = async (
  extension: BotExtension,
  stage: BotStageName,
  kind: "stage.message" | "stage.handler",
  stagePayload: RemoteStagePayload,
  base: BotContext
): Promise<unknown> => {
  const invoke = async <TCtx extends BotContext>(
    hook: StageHookConfig<TCtx> | undefined,
    ctx: TCtx
  ): Promise<unknown> => {
    const fns = extractStageFunctions(hook);
    const fn = kind === "stage.message" ? fns.messageFn : fns.handlerFn;
    if (fn === undefined) {
      return undefined;
    }
    let output: unknown;
    await runWithMiddleware(extension, ctx, async () => {
      output = await fn(ctx);
    });
    return output;
  };

  const { stages } = extension;
  if (stages === undefined) {
    return undefined;
  }

  if (stagePayload.ctxKind === "start") {
    const ctx: BotStartContext = {
      ...base,
      message: stagePayload.message,
      startPayload: stagePayload.startPayload,
    };
    if (stage === "beforeRegisterPrompt") {
      return await invoke(stages.beforeRegisterPrompt, ctx);
    }
    if (stage === "alreadyRegistered") {
      return await invoke(stages.alreadyRegistered, ctx);
    }
  }

  if (stagePayload.ctxKind === "registration" && stage === "afterRegister") {
    const ctx: BotRegistrationContext = {
      ...base,
      message: stagePayload.message,
      receiver: stagePayload.receiver,
    };
    return await invoke(stages.afterRegister, ctx);
  }

  if (stagePayload.ctxKind === "command") {
    const ctx: BotCommandContext = {
      ...base,
      message: stagePayload.message,
      command: stagePayload.command,
      args: stagePayload.args,
      fromButton: stagePayload.fromButton,
    };
    if (stage === "help") {
      return await invoke(stages.help, ctx);
    }
    if (stage === "unknownCommand") {
      return await invoke(stages.unknownCommand, ctx);
    }
  }

  if (stagePayload.ctxKind === "message") {
    const ctx: BotMessageContext = {
      ...base,
      message: stagePayload.message,
      text: stagePayload.text,
    };
    if (stage === "unregisteredMessage") {
      return await invoke(stages.unregisteredMessage, ctx);
    }
    if (stage === "invalidPassword") {
      return await invoke(stages.invalidPassword, ctx);
    }
    if (stage === "passwordLockout") {
      return await invoke(stages.passwordLockout, ctx);
    }
  }

  if (stagePayload.ctxKind === "leave") {
    const ctx: BotLeaveContext = {
      ...base,
      reason: stagePayload.reason,
      removedByAdminId: stagePayload.removedByAdminId,
    };
    if (stage === "leave") {
      return await invoke(stages.leave, ctx);
    }
    if (stage === "removedByAdmin") {
      return await invoke(stages.removedByAdmin, ctx);
    }
  }

  return undefined;
};

const executeActionInvocation = async (
  extension: BotExtension,
  req: Extract<RemoteInvocationRequest, { readonly kind: "action.handler" }>,
  base: BotContext,
  transport: HubRpcTransport
): Promise<{ readonly callbackAnswered: boolean }> => {
  const action = extension.actions?.find((a) => a.id === req.actionId);
  if (action === undefined) {
    return { callbackAnswered: false };
  }

  let callbackAnswered = false;
  const ctx: BotCallbackContext = {
    ...base,
    callbackQuery: req.callbackQuery,
    actionId: req.actionId,
    payload: req.payload,
    answer: async (toast, opts) => {
      if (callbackAnswered) {
        return;
      }
      callbackAnswered = true;
      await transport.json(
        "POST",
        `/v1/bot/callbacks/${encodeURIComponent(req.callbackQuery.id)}/answer`,
        { text: toast, showAlert: opts?.showAlert }
      );
    },
    edit: async (input) => {
      if (req.callbackQuery.message === undefined) {
        await base.reply(input);
        return;
      }
      await base.editMessage(req.callbackQuery.message.message_id, input);
    },
    clearButtons: async () => {
      if (req.callbackQuery.message === undefined) {
        return;
      }
      await transport.json("POST", "/v1/bot/clear-buttons", {
        chatId: req.callbackQuery.message.chat.id,
        telegramMessageId: req.callbackQuery.message.message_id,
      });
    },
    deleteSourceMessage: async () => {
      if (req.callbackQuery.message === undefined) {
        return;
      }
      await base.deleteMessage(req.callbackQuery.message.message_id);
    },
  };

  await runWithMiddleware(extension, ctx, async () => {
    await action.handler(ctx);
  });

  return { callbackAnswered };
};

const buildVisibilityContext = (
  req: RemoteInvocationRequest,
  transport: HubRpcTransport
): BotVisibilityContext => ({
  chatId: req.chatId,
  user: req.user,
  receiver: req.receiver,
  isRegistered: req.isRegistered,
  isAdmin: req.isAdmin,
  state: createRemoteUserState(transport, req.chatId),
});

const executeRegistrationInvocation = async (
  extension: BotExtension,
  req: Extract<
    RemoteInvocationRequest,
    { readonly kind: "beforeRegister" | "beforeFinalizeRegister" }
  >,
  base: BotContext
): Promise<{ readonly result?: unknown }> => {
  const startCtx: BotStartContext = {
    ...base,
    message: req.message,
    startPayload: req.startPayload,
  };
  const hook =
    req.kind === "beforeRegister"
      ? extension.registration?.beforeRegister
      : extension.registration?.beforeFinalizeRegister;
  if (hook === undefined) {
    return { result: undefined };
  }
  let decision: unknown;
  await runWithMiddleware(extension, startCtx, async () => {
    decision = await hook(startCtx);
  });
  return { result: decision };
};

const executeCommandOrButtonInvocation = async (
  extension: BotExtension,
  req: Extract<
    RemoteInvocationRequest,
    { readonly kind: "menuButton.handler" | "command.handler" }
  >,
  base: BotContext
): Promise<{ readonly result?: unknown }> => {
  if (req.kind === "menuButton.handler") {
    const btn = extension.menuButtons?.find((b) => b.id === req.buttonId);
    if (btn === undefined) {
      return {};
    }
    const cmdCtx: BotCommandContext = {
      ...base,
      message: req.message,
      command: btn.id,
      args: "",
      fromButton: true,
    };
    await runWithMiddleware(extension, cmdCtx, async () => {
      await btn.handler(cmdCtx);
    });
    return {};
  }

  const cmd = extension.commands?.find(
    (c) => c.name.trim().toLowerCase() === req.command.trim().toLowerCase()
  );
  if (cmd === undefined) {
    return {};
  }
  const cmdCtx: BotCommandContext = {
    ...base,
    message: req.message,
    command: req.command,
    args: req.args,
    fromButton: false,
  };
  await runWithMiddleware(extension, cmdCtx, async () => {
    await cmd.handler(cmdCtx);
  });
  return {};
};

const dispatchRemoteInvocation = async (
  extension: BotExtension,
  req: RemoteInvocationRequest,
  transport: HubRpcTransport,
  client: PulsegramClient,
  logger: Logger,
  signal: AbortSignal
): Promise<{
  readonly result?: unknown;
  readonly callbackAnswered?: boolean;
}> => {
  if (req.kind === "menuButton.visibility") {
    const btn = extension.menuButtons?.find((b) => b.id === req.buttonId);
    if (btn === undefined || typeof btn.visibility !== "function") {
      return { result: false };
    }
    return {
      result: await btn.visibility(buildVisibilityContext(req, transport)),
    };
  }

  if (req.kind === "keyboard.layout") {
    const layoutFn = extension.keyboard?.layout;
    if (typeof layoutFn !== "function") {
      return { result: [] };
    }
    return {
      result: await layoutFn(
        buildVisibilityContext(req, transport),
        req.builtins
      ),
    };
  }

  const base = buildRemoteBaseContext(req, transport, client, logger, signal);

  if (req.kind === "beforeRegister" || req.kind === "beforeFinalizeRegister") {
    return await executeRegistrationInvocation(extension, req, base);
  }

  if (req.kind === "menuButton.handler" || req.kind === "command.handler") {
    return await executeCommandOrButtonInvocation(extension, req, base);
  }

  if (req.kind === "action.handler") {
    return await executeActionInvocation(extension, req, base, transport);
  }

  if (req.kind === "stage.message" || req.kind === "stage.handler") {
    const result = await runTypedStageInvocation(
      extension,
      req.stage,
      req.kind,
      req.stagePayload,
      base
    );
    return { result };
  }

  if (req.kind === "onMessage" && extension.onMessage !== undefined) {
    const msgCtx: BotMessageContext = {
      ...base,
      message: req.message,
      text: req.text,
    };
    const { onMessage } = extension;
    await runWithMiddleware(extension, msgCtx, async () => {
      await onMessage(msgCtx);
    });
  }

  return {};
};

interface ParsedSseFrame {
  readonly event: string;
  readonly data: string;
}

const extractSseFrames = (
  buffer: string
): { readonly frames: ParsedSseFrame[]; readonly rest: string } => {
  const normalized = buffer.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: ParsedSseFrame[] = [];

  for (const block of blocks) {
    if (block.trim().length === 0) {
      continue;
    }
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) {
        continue;
      }
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      frames.push({ event, data: dataLines.join("\n") });
    }
  }

  return { frames, rest };
};

interface OpenedStream {
  readonly sessionId: string;
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly decoder: TextDecoder;
  readonly initialBuffer: string;
}

const openRemoteStream = async (
  transport: HubRpcTransport,
  manifest: RemoteBotManifest,
  signal: AbortSignal
): Promise<OpenedStream> => {
  const reg = await transport.json(
    "PUT",
    "/v1/bot/extension",
    manifest,
    signal
  );
  const sessionId = typeof reg.sessionId === "string" ? reg.sessionId : "";
  if (sessionId.length === 0) {
    throw createHubUnavailableError(
      "Hub did not return a sessionId from PUT /v1/bot/extension"
    );
  }

  const streamResponse = await fetch(
    `${transport.baseUrl}/v1/bot/extension/${encodeURIComponent(sessionId)}/stream`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${transport.hubSecret}`,
        accept: "text/event-stream",
      },
      signal,
    }
  );
  if (!streamResponse.ok || streamResponse.body === null) {
    return await throwForHttpStatus(
      streamResponse,
      `/v1/bot/extension/${sessionId}/stream`
    );
  }

  const reader = streamResponse.body.getReader();
  const decoder = new TextDecoder();

  let initialBuffer = "";
  while (!initialBuffer.includes(": connected")) {
    // oxlint-disable-next-line no-await-in-loop -- intentional sequential SSE handshake chunk read
    const chunk = await reader.read();
    if (chunk.done) {
      throw createHubUnavailableError(
        "Remote bot SSE stream closed before handshake completed"
      );
    }
    const bytes = chunk.value instanceof Uint8Array ? chunk.value : undefined;
    initialBuffer += decoder.decode(bytes, { stream: true });
  }

  return { sessionId, reader, decoder, initialBuffer };
};

interface ActiveInvocation {
  readonly ac: AbortController;
  readonly promise: Promise<void>;
}

const launchRemoteInvocation = (params: {
  readonly extension: BotExtension;
  readonly req: RemoteInvocationRequest;
  readonly transport: HubRpcTransport;
  readonly client: PulsegramClient;
  readonly logger: Logger;
  readonly disconnectSignal: AbortSignal;
  readonly isDisconnected: () => boolean;
  readonly heartbeatIntervalMs: number;
  readonly onError: ((error: Error) => void) | undefined;
  readonly activeInvocations: Map<string, ActiveInvocation>;
}): void => {
  const ac = new AbortController();
  const hbTimer = setInterval(() => {
    if (ac.signal.aborted || params.isDisconnected()) {
      return;
    }
    void params.transport
      .json(
        "POST",
        `/v1/bot/invocations/${encodeURIComponent(params.req.invocationId)}/heartbeat`,
        { sessionId: params.req.sessionId },
        params.disconnectSignal
      )
      .catch(() => {
        // Best-effort heartbeat
      });
  }, params.heartbeatIntervalMs);
  hbTimer.unref();

  const run = async (): Promise<void> => {
    let payload: RemoteInvocationResultPayload;
    try {
      const outcome = await dispatchRemoteInvocation(
        params.extension,
        params.req,
        params.transport,
        params.client,
        params.logger,
        ac.signal
      );
      payload = {
        sessionId: params.req.sessionId,
        ok: true,
        result: outcome.result,
        callbackAnswered: outcome.callbackAnswered,
      };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      params.onError?.(err);
      payload = {
        sessionId: params.req.sessionId,
        ok: false,
        error: err.message,
      };
    }

    if (!ac.signal.aborted && !params.isDisconnected()) {
      try {
        await params.transport.json(
          "POST",
          `/v1/bot/invocations/${encodeURIComponent(params.req.invocationId)}/result`,
          payload,
          params.disconnectSignal
        );
      } catch {
        // Stream may already have closed
      }
    }
  };

  const promise = run().finally(() => {
    clearInterval(hbTimer);
    params.activeInvocations.delete(params.req.invocationId);
  });

  params.activeInvocations.set(params.req.invocationId, { ac, promise });
};

const processSseFrames = (
  frames: readonly ParsedSseFrame[],
  onInvocation: (req: RemoteInvocationRequest) => void,
  activeInvocations: Map<string, ActiveInvocation>
): void => {
  for (const frame of frames) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.data);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    if (frame.event === "bot.invocation" && isRemoteInvocationRequest(parsed)) {
      onInvocation(parsed);
    } else if (
      frame.event === "bot.invocation.abort" &&
      typeof parsed.invocationId === "string"
    ) {
      const evt: RemoteInvocationAbortEvent = {
        invocationId: parsed.invocationId,
        sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
      };
      activeInvocations.get(evt.invocationId)?.ac.abort();
    }
  }
};

const resolveRemoteConnectionSetup = (
  extensionInput: ResolvableBotInput,
  options: ConnectRemoteBotInternalOptions | undefined
): {
  readonly extension: BotExtension;
  readonly manifest: RemoteBotManifest;
  readonly transport: HubRpcTransport;
  readonly client: PulsegramClient;
  readonly logger: Logger;
} => {
  const opts = options ?? {};
  const cfgInput = opts.configInput ?? {};
  const extension = resolveBotInput(extensionInput);
  validateBotExtension(extension);
  const manifest = serializeBotManifest(extension);

  const resolvedConfig = resolveConfig(
    {
      ...cfgInput,
      hubUrl: opts.hubUrl ?? cfgInput.hubUrl,
      hubSecret: opts.hubSecret ?? cfgInput.hubSecret,
      dataDir: opts.dataDir ?? cfgInput.dataDir,
    },
    { requireAuth: false }
  );

  const hubSecret =
    resolvedConfig.hubSecret ??
    readHubSecretIfExists(resolvedConfig.dataDir) ??
    "";
  if (hubSecret.length === 0) {
    throw createAuthError(
      `Hub secret not found. Pass hubSecret or ensure ${resolvedConfig.dataDir} has a hub secret.`
    );
  }

  const logger = opts.logger ?? createLogger({ scope: "pulsegram-remote-bot" });
  const transport = createHubRpcTransport(resolvedConfig.hubUrl, hubSecret);
  const client =
    opts.existingClient ??
    opts.createHubClient?.({
      mode: "hub",
      hubUrl: resolvedConfig.hubUrl,
      hubSecret,
      dataDir: resolvedConfig.dataDir,
      autoSpawnDaemon: false,
      fallbackToDirect: false,
      logger,
    });
  if (client === undefined) {
    throw createValidationError(
      "connectRemoteBot requires existingClient or createHubClient"
    );
  }

  return { extension, manifest, transport, client, logger };
};

export const connectRemoteBot = async (
  extensionInput: ResolvableBotInput,
  options?: ConnectRemoteBotInternalOptions
): Promise<ConnectedBot> => {
  const { extension, manifest, transport, client, logger } =
    resolveRemoteConnectionSetup(extensionInput, options);

  const reconnect = options?.reconnect ?? true;
  const reconnectBaseDelayMs =
    options?.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
  const reconnectMaxDelayMs =
    options?.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
  const heartbeatIntervalMs =
    options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;

  const disconnectAc = new AbortController();
  let disconnected = false;
  let connected = false;
  let currentSessionId: string | null = null;
  let currentReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const activeInvocations = new Map<string, ActiveInvocation>();

  const abortAllActiveInvocations = (): void => {
    for (const entry of activeInvocations.values()) {
      entry.ac.abort();
    }
  };

  const handleFrames = (frames: readonly ParsedSseFrame[]): void => {
    processSseFrames(
      frames,
      (req) => {
        launchRemoteInvocation({
          extension,
          req,
          transport,
          client,
          logger,
          disconnectSignal: disconnectAc.signal,
          isDisconnected: () => disconnected,
          heartbeatIntervalMs,
          onError: options?.onError,
          activeInvocations,
        });
      },
      activeInvocations
    );
  };

  const readStreamLoop = async (opened: OpenedStream): Promise<void> => {
    currentReader = opened.reader;
    const { frames: initialFrames, rest: initialRest } = extractSseFrames(
      opened.initialBuffer
    );
    handleFrames(initialFrames);

    let buffer = initialRest;
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- intentional sequential SSE frame read loop to avoid async recursion heap growth
      const chunk = await opened.reader.read();
      if (chunk.done) {
        return;
      }
      const next =
        buffer + opened.decoder.decode(chunk.value, { stream: true });
      const { frames, rest } = extractSseFrames(next);
      buffer = rest;
      handleFrames(frames);
    }
  };

  const onPreConnectAbort = (): void => {
    disconnectAc.abort();
  };
  if (options?.signal !== undefined) {
    if (options.signal.aborted) {
      const reason: unknown = options.signal.reason;
      throw reason instanceof Error
        ? reason
        : new Error("Remote bot connection aborted");
    }
    options.signal.addEventListener("abort", onPreConnectAbort, { once: true });
  }

  let firstOpened: OpenedStream;
  try {
    firstOpened = await openRemoteStream(
      transport,
      manifest,
      disconnectAc.signal
    );
  } finally {
    options?.signal?.removeEventListener("abort", onPreConnectAbort);
  }
  currentSessionId = firstOpened.sessionId;
  connected = true;

  const consumeActiveStream = async (
    opened: OpenedStream
  ): Promise<boolean> => {
    let streamError: Error | undefined;
    try {
      await readStreamLoop(opened);
    } catch (error) {
      if (!disconnected && !disconnectAc.signal.aborted) {
        streamError = error instanceof Error ? error : new Error(String(error));
      }
    }
    currentReader = null;
    connected = false;
    currentSessionId = null;
    abortAllActiveInvocations();

    if (disconnected || disconnectAc.signal.aborted) {
      return false;
    }
    options?.onDisconnect?.(streamError);
    return reconnect;
  };

  const runReconnectLoop = async (initial: OpenedStream): Promise<void> => {
    let active: OpenedStream | null = initial;
    let delayMs = reconnectBaseDelayMs;

    // oxlint-disable-next-line no-unmodified-loop-condition -- disconnected is mutated by disconnect() asynchronously while sleeping/reading
    while (!disconnected && !disconnectAc.signal.aborted) {
      if (active !== null) {
        // oxlint-disable-next-line no-await-in-loop -- intentional sequential reconnect loop consuming one active stream at a time
        const shouldContinue = await consumeActiveStream(active);
        active = null;
        if (!shouldContinue) {
          return;
        }
      }

      try {
        // oxlint-disable-next-line no-await-in-loop -- intentional sequential reconnect backoff sleep
        await abortableSleep(delayMs, disconnectAc.signal);
      } catch {
        return;
      }
      if (disconnected || disconnectAc.signal.aborted) {
        return;
      }

      try {
        // oxlint-disable-next-line no-await-in-loop -- intentional sequential reconnect attempt
        const reopened = await openRemoteStream(
          transport,
          manifest,
          disconnectAc.signal
        );
        currentSessionId = reopened.sessionId;
        connected = true;
        delayMs = reconnectBaseDelayMs;
        active = reopened;
        options?.onReconnect?.();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        options?.onError?.(err);
        if (isNonRetryableReconnectError(error)) {
          return;
        }
        delayMs = Math.min(reconnectMaxDelayMs, delayMs * 2);
      }
    }
  };

  const loopPromise = runReconnectLoop(firstOpened);
  const disconnectState: { promise: Promise<void> | null } = { promise: null };

  const onExternalAbort = (): void => {
    void disconnect();
  };

  const disconnect = async (): Promise<void> => {
    if (disconnectState.promise !== null) {
      await disconnectState.promise;
      return;
    }
    disconnected = true;
    connected = false;
    const sid = currentSessionId;
    currentSessionId = null;
    options?.signal?.removeEventListener("abort", onExternalAbort);

    disconnectState.promise = (async () => {
      disconnectAc.abort();
      abortAllActiveInvocations();

      if (currentReader !== null) {
        try {
          await currentReader.cancel();
        } catch {
          // Ignore cancel errors
        }
        currentReader = null;
      }

      if (sid !== null) {
        try {
          await transport.json(
            "DELETE",
            `/v1/bot/extension/${encodeURIComponent(sid)}`,
            undefined,
            AbortSignal.timeout(2000)
          );
        } catch {
          // Best-effort detach
        }
      }

      const inflight: Promise<void>[] = [];
      for (const entry of activeInvocations.values()) {
        inflight.push(entry.promise);
      }
      await Promise.allSettled([loopPromise, ...inflight]);
    })();

    await disconnectState.promise;
  };

  if (options?.signal !== undefined) {
    if (options.signal.aborted) {
      await disconnect();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const closed: Promise<void> = (async () => {
    await loopPromise;
    if (disconnectState.promise !== null) {
      await disconnectState.promise;
      return;
    }
    disconnected = true;
    connected = false;
    currentSessionId = null;
    options?.signal?.removeEventListener("abort", onExternalAbort);
    const inflight: Promise<void>[] = [];
    for (const entry of activeInvocations.values()) {
      inflight.push(entry.promise);
    }
    await Promise.allSettled(inflight);
  })();

  return {
    sessionId: () => currentSessionId,
    isConnected: () => connected,
    client,
    closed,
    disconnect,
  };
};
