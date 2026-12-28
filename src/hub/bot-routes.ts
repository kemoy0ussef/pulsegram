import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import { buildCustomInlineKeyboard } from "../bot/buttons.js";
import type { InlineButtonSpec } from "../bot/buttons.js";
import { editBotMessage, sendBotMessage } from "../bot/context.js";
import { MAX_FLOW_WAIT_CHUNK_MS } from "../bot/flows.js";
import type { BotFlowManager } from "../bot/flows.js";
import {
  BotCallbackAnswerBodySchema,
  BotClearButtonsBodySchema,
  BotDeleteBodySchema,
  BotEditBodySchema,
  BotFlowAskBodySchema,
  BotFlowFinalizeBodySchema,
  BotFlowStartBodySchema,
  BotFlowWaitBodySchema,
  BotRefreshKeyboardBodySchema,
  BotReplyBodySchema,
  BotReplyFileJsonBodySchema,
  RemoteBotManifestSchema,
  RemoteInvocationHeartbeatSchema,
  RemoteInvocationResultSchema,
  UserStatePutBodySchema,
} from "../bot/remote-protocol.js";
import type { RemoteBotManifest } from "../bot/remote-protocol.js";
import { createValidationError } from "../core/errors.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import { TELEGRAM_MAX_UPLOAD_BYTES } from "../telegram/client.js";
import type {
  TelegramClient,
  TelegramUploadInput,
} from "../telegram/client.js";
import { TelegramApiError } from "../telegram/errors.js";
import {
  MAX_MULTIPART_BODY_BYTES,
  parseIntParam,
  parseMultipartFormData,
  readJsonBody,
  readRawBody,
  sendError,
  sendJson,
} from "./http-helpers.js";
import type { RemoteExtensionBridge } from "./remote-bridge.js";
import type { UpdateRouter } from "./router.js";
import { InlineButtonsRowsSchema } from "./schemas.js";

export interface BotRoutesDeps {
  readonly repos: PulsegramRepositories;
  readonly telegram: TelegramClient;
  readonly flows: BotFlowManager;
  readonly router: UpdateRouter;
  readonly bridge: RemoteExtensionBridge;
  readonly allowLocalFilePath: boolean;
}

const isMessageNotModifiedError = (error: unknown): boolean =>
  error instanceof TelegramApiError &&
  error.statusCode === 400 &&
  /message is not modified/iu.test(error.description);

const parseMultipartInlineButtons = (
  raw: string | undefined
): readonly (readonly InlineButtonSpec[])[] | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw createValidationError(
      "Invalid inlineButtons JSON in multipart form",
      {
        cause: error,
      }
    );
  }
  return InlineButtonsRowsSchema.parse(parsed);
};

const requirePositiveIntParam = (
  raw: string | undefined,
  fieldName: string
): number => {
  const parsed = raw === undefined ? null : parseIntParam(raw);
  if (parsed === null || parsed <= 0) {
    throw createValidationError(
      `Invalid ${fieldName}: expected positive integer`
    );
  }
  return parsed;
};

const routeUserState = async (
  deps: BotRoutesDeps,
  method: string,
  segments: readonly string[],
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  // /v1/users/:userId/state or /v1/users/:userId/state/:key
  if (segments.length < 4 || segments[3] !== "state") {
    return false;
  }
  const userId = requirePositiveIntParam(segments[2], "userId");

  if (segments.length === 4) {
    if (method === "GET") {
      sendJson(res, 200, { state: deps.repos.getAllUserState(userId) });
      return true;
    }
    if (method === "DELETE") {
      sendJson(res, 200, { clearedCount: deps.repos.clearUserState(userId) });
      return true;
    }
    return false;
  }

  if (segments.length === 5 && segments[4] !== undefined) {
    const key = decodeURIComponent(segments[4]);
    if (method === "GET") {
      const value = deps.repos.getUserState(userId, key);
      sendJson(res, 200, { found: value !== undefined, value });
      return true;
    }
    if (method === "PUT") {
      const rawBody = await readJsonBody(req);
      const parsed = UserStatePutBodySchema.parse(rawBody);
      deps.repos.setUserState(userId, key, parsed.value);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === "DELETE") {
      const deleted = deps.repos.deleteUserState(userId, key);
      sendJson(res, 200, { deleted });
      return true;
    }
  }

  return false;
};

const sendBotFileUpload = async (
  telegram: TelegramClient,
  params: {
    readonly chatId: number;
    readonly upload: TelegramUploadInput;
    readonly kind: "document" | "photo";
    readonly caption?: string | undefined;
    readonly silent?: boolean | undefined;
    readonly replyToMessageId?: number | undefined;
    readonly inlineButtons?:
      | readonly (readonly InlineButtonSpec[])[]
      | undefined;
  }
): Promise<number | null> => {
  const replyMarkup =
    params.inlineButtons === undefined
      ? undefined
      : buildCustomInlineKeyboard(params.inlineButtons);
  const sent =
    params.kind === "photo"
      ? await telegram.sendPhoto({
          chatId: params.chatId,
          file: params.upload,
          caption: params.caption,
          disableNotification: params.silent,
          replyToMessageId: params.replyToMessageId,
          replyMarkup,
        })
      : await telegram.sendDocument({
          chatId: params.chatId,
          file: params.upload,
          caption: params.caption,
          disableNotification: params.silent,
          replyToMessageId: params.replyToMessageId,
          replyMarkup,
        });
  return sent.message_id;
};

const handleBotReplyFileRoute = async (
  deps: BotRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const contentType = req.headers["content-type"] ?? "";
  if (contentType.toLowerCase().startsWith("multipart/form-data")) {
    const rawBuffer = await readRawBody(req, MAX_MULTIPART_BODY_BYTES);
    const form = parseMultipartFormData(rawBuffer, contentType);
    const filePart = form.files.get("file");
    if (filePart === undefined) {
      throw createValidationError('Missing "file" field in multipart upload');
    }
    if (filePart.data.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File exceeds Telegram's ${String(TELEGRAM_MAX_UPLOAD_BYTES)}-byte upload limit`
      );
    }
    const chatId = requirePositiveIntParam(form.fields.get("chatId"), "chatId");
    const rawKind = form.fields.get("kind");
    const kind: "document" | "photo" =
      rawKind === "photo" ? "photo" : "document";
    const caption = form.fields.get("caption");
    const silent = form.fields.get("silent") === "true";
    const replyToRaw = form.fields.get("replyToMessageId");
    const replyToMessageId =
      replyToRaw !== undefined && replyToRaw.length > 0
        ? requirePositiveIntParam(replyToRaw, "replyToMessageId")
        : undefined;
    const inlineButtons = parseMultipartInlineButtons(
      form.fields.get("inlineButtons")
    );
    const telegramMessageId = await sendBotFileUpload(deps.telegram, {
      chatId,
      upload: {
        buffer: filePart.data,
        filename: filePart.filename,
        mimeType: filePart.mimeType,
      },
      kind,
      caption,
      silent: silent || undefined,
      replyToMessageId,
      inlineButtons,
    });
    sendJson(res, 200, { telegramMessageId });
    return;
  }

  if (!deps.allowLocalFilePath) {
    throw createValidationError(
      "JSON filePath uploads are only permitted on local hubs; send multipart/form-data instead."
    );
  }

  const body = BotReplyFileJsonBodySchema.parse(await readJsonBody(req));
  const resolved = path.resolve(body.filePath);
  if (!existsSync(resolved)) {
    throw createValidationError(`File not found: ${resolved}`);
  }
  const data = readFileSync(resolved);
  if (data.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
    throw createValidationError(
      `File exceeds Telegram's ${String(TELEGRAM_MAX_UPLOAD_BYTES)}-byte upload limit`
    );
  }
  const telegramMessageId = await sendBotFileUpload(deps.telegram, {
    chatId: body.chatId,
    upload: { buffer: data, filename: path.basename(resolved) },
    kind: body.kind ?? "document",
    caption: body.caption,
    silent: body.silent,
    replyToMessageId: body.replyToMessageId,
    inlineButtons: body.inlineButtons,
  });
  sendJson(res, 200, { telegramMessageId });
};

const handleBotFlowAskRoute = async (
  deps: BotRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const body = BotFlowAskBodySchema.parse(await readJsonBody(req));
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const ac = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  res.once("close", onClose);
  try {
    const result = await deps.flows.ask(
      body.chatId,
      body.question,
      {
        buttons: body.buttons,
        timeoutMs: body.timeoutMs,
        ttlMs: body.ttlMs,
        allowUnreplied: body.allowUnreplied,
        editOnClose: body.editOnClose,
        source: body.source,
        silent: body.silent,
        correlationId: body.correlationId,
        sensitive: body.sensitive,
        onMismatch: "resolve",
        maxReprompts: 0,
      },
      ac.signal
    );
    if (!res.writableEnded) {
      sendJson(res, 200, { result });
    }
  } finally {
    res.off("close", onClose);
  }
};

const handleBotFlowStartRoute = async (
  deps: BotRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const body = BotFlowStartBodySchema.parse(await readJsonBody(req));
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const prompt = await deps.flows.startAttempt({
    chatId: body.chatId,
    question: body.question,
    buttons: body.buttons,
    ttlMs: body.ttlMs,
    allowUnreplied: body.allowUnreplied,
    editOnClose: body.editOnClose,
    source: body.source,
    silent: body.silent,
    correlationId: body.correlationId,
    sensitive: body.sensitive,
  });
  if (!res.writableEnded) {
    sendJson(res, 200, { prompt });
  }
};

const handleBotFlowWaitRoute = async (
  deps: BotRoutesDeps,
  promptId: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const body = BotFlowWaitBodySchema.parse(await readJsonBody(req));
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const cappedTimeoutMs = Math.min(
    MAX_FLOW_WAIT_CHUNK_MS,
    Math.max(1, body.timeoutMs ?? MAX_FLOW_WAIT_CHUNK_MS)
  );
  const ac = new AbortController();
  const onClose = (): void => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  res.once("close", onClose);
  try {
    const outcome = await deps.flows.waitAttempt(
      promptId,
      cappedTimeoutMs,
      ac.signal
    );
    if (!res.writableEnded) {
      if (outcome.kind === "settled") {
        sendJson(res, 200, {
          status: "settled",
          result: {
            status: outcome.prompt.status,
            promptId: outcome.prompt.id,
            telegramMessageId: outcome.prompt.telegramMessageId,
            matched: outcome.prompt.status === "answered",
            text: outcome.prompt.answerText,
            value: outcome.prompt.answerValue,
            source: outcome.prompt.answerSource,
            answerMessageId: outcome.prompt.answerMessageId,
            answeredAt: outcome.prompt.answeredAt,
          },
        });
      } else {
        sendJson(res, 200, { status: outcome.kind });
      }
    }
  } finally {
    res.off("close", onClose);
  }
};

const handleBotFlowFinalizeRoute = async (
  deps: BotRoutesDeps,
  promptId: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  const body = BotFlowFinalizeBodySchema.parse(await readJsonBody(req));
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const result = await deps.flows.finalizeAttempt(promptId, body.reason);
  if (!res.writableEnded) {
    sendJson(res, 200, { result });
  }
};

const handleBotSimplePostAction = async (
  deps: BotRoutesDeps,
  sub: string | undefined,
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  if (sub === "reply") {
    const body = BotReplyBodySchema.parse(await readJsonBody(req));
    const telegramMessageId = await sendBotMessage(
      deps.telegram,
      body.chatId,
      body.payload
    );
    sendJson(res, 200, { telegramMessageId });
    return true;
  }
  if (sub === "reply-file") {
    await handleBotReplyFileRoute(deps, req, res);
    return true;
  }
  if (sub === "edit") {
    const body = BotEditBodySchema.parse(await readJsonBody(req));
    await editBotMessage(
      deps.telegram,
      body.chatId,
      body.telegramMessageId,
      body.payload
    );
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (sub === "delete") {
    const body = BotDeleteBodySchema.parse(await readJsonBody(req));
    await deps.telegram.deleteMessage(body.chatId, body.telegramMessageId);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (sub === "clear-buttons") {
    const body = BotClearButtonsBodySchema.parse(await readJsonBody(req));
    try {
      await deps.telegram.editMessageReplyMarkup({
        chatId: body.chatId,
        messageId: body.telegramMessageId,
        replyMarkup: { inline_keyboard: [] },
      });
    } catch (error) {
      if (!isMessageNotModifiedError(error)) {
        throw error;
      }
    }
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (sub === "refresh-keyboard") {
    const body = BotRefreshKeyboardBodySchema.parse(await readJsonBody(req));
    const kb = await deps.router.buildReplyKeyboardForChat(
      body.chatId,
      body.user ?? null
    );
    const sent = await deps.telegram.sendMessage({
      chatId: body.chatId,
      text: body.text ?? "✓",
      parseMode: "HTML",
      replyMarkup: kb ?? { remove_keyboard: true },
    });
    sendJson(res, 200, { telegramMessageId: sent.at(-1)?.message_id ?? null });
    return true;
  }
  return false;
};

const routeBotActionEndpoints = async (
  deps: BotRoutesDeps,
  method: string,
  segments: readonly string[],
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const sub = segments.at(2);
  const seg3 = segments.at(3);
  const seg4 = segments.at(4);

  if (segments.length === 3 && method === "POST") {
    return await handleBotSimplePostAction(deps, sub, req, res);
  }

  if (
    sub === "callbacks" &&
    segments.length === 5 &&
    seg4 === "answer" &&
    method === "POST" &&
    seg3 !== undefined
  ) {
    const callbackQueryId = decodeURIComponent(seg3);
    const body = BotCallbackAnswerBodySchema.parse(await readJsonBody(req));
    await deps.telegram.answerCallbackQuery({
      callbackQueryId,
      text: body.text,
      showAlert: body.showAlert,
    });
    deps.bridge.markCallbackAnswered(callbackQueryId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (sub === "flows" && method === "POST") {
    if (segments.length === 4 && seg3 === "ask") {
      await handleBotFlowAskRoute(deps, req, res);
      return true;
    }
    if (segments.length === 4 && seg3 === "start") {
      await handleBotFlowStartRoute(deps, req, res);
      return true;
    }
    if (segments.length === 5 && seg3 !== undefined && seg4 === "wait") {
      await handleBotFlowWaitRoute(deps, decodeURIComponent(seg3), req, res);
      return true;
    }
    if (segments.length === 5 && seg3 !== undefined && seg4 === "finalize") {
      await handleBotFlowFinalizeRoute(
        deps,
        decodeURIComponent(seg3),
        req,
        res
      );
      return true;
    }
  }

  return false;
};

const routeBotExtensionLifecycle = async (
  deps: BotRoutesDeps,
  method: string,
  segments: readonly string[],
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const sub = segments.at(2);

  if (sub === "extension" && segments.length === 3 && method === "PUT") {
    const raw = await readJsonBody(req);
    const manifest: RemoteBotManifest = RemoteBotManifestSchema.parse(raw);
    const { sessionId } = deps.bridge.registerSession(manifest);
    sendJson(res, 200, { sessionId });
    return true;
  }

  if (
    sub === "extension" &&
    segments.length === 5 &&
    segments[4] === "stream" &&
    method === "GET" &&
    segments[3] !== undefined
  ) {
    const sessionId = decodeURIComponent(segments[3]);
    const attached = deps.bridge.attachStream(sessionId, res);
    if (!attached) {
      sendError(res, 404, "NOT_FOUND", "Unknown or expired remote bot session");
    }
    return true;
  }

  if (
    sub === "extension" &&
    segments.length === 4 &&
    method === "DELETE" &&
    segments[3] !== undefined
  ) {
    const sessionId = decodeURIComponent(segments[3]);
    const detached = deps.bridge.detachSession(sessionId);
    sendJson(res, 200, { detached });
    return true;
  }

  if (
    sub === "invocations" &&
    segments.length === 5 &&
    method === "POST" &&
    segments[3] !== undefined
  ) {
    const invocationId = decodeURIComponent(segments[3]);
    if (segments[4] === "result") {
      const payload = RemoteInvocationResultSchema.parse(
        await readJsonBody(req)
      );
      const ok = deps.bridge.resolveInvocation(invocationId, payload);
      sendJson(res, 200, { ok });
      return true;
    }
    if (segments[4] === "heartbeat") {
      const payload = RemoteInvocationHeartbeatSchema.parse(
        await readJsonBody(req)
      );
      const ok = deps.bridge.heartbeatInvocation(
        invocationId,
        payload.sessionId
      );
      sendJson(res, 200, { ok });
      return true;
    }
  }

  return false;
};

export const tryDispatchBotRoutes = async (
  deps: BotRoutesDeps,
  method: string,
  segments: readonly string[],
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> => {
  const [, resource] = segments;
  if (resource === "users") {
    return await routeUserState(deps, method, segments, req, res);
  }
  if (resource === "bot") {
    if (await routeBotExtensionLifecycle(deps, method, segments, req, res)) {
      return true;
    }
    return await routeBotActionEndpoints(deps, method, segments, req, res);
  }
  return false;
};
