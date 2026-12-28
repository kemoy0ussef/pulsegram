import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_API_BASE_URL } from "../core/config.js";
import { createValidationError } from "../core/errors.js";
import {
  chunkTextForTelegram,
  escapeHtml,
  sliceSafeUtf16,
  splitCaptionForTelegram,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../core/format.js";
import { redactSecrets } from "../core/logger.js";
import type { OversizeMode } from "../core/types.js";
import { OVERSIZE_DOCUMENT_CAPTION } from "../hub/messages.js";
import { TelegramApiError } from "./errors.js";
import { withTelegramRetry } from "./retry.js";
import type {
  InlineKeyboardMarkup,
  TelegramApiResponse,
  TelegramBotCommand,
  TelegramBotCommandScope,
  TelegramFile,
  TelegramMenuButton,
  TelegramMessage,
  TelegramParseMode,
  TelegramReplyMarkup,
  TelegramUpdate,
  TelegramUser,
} from "./types.js";

export const TELEGRAM_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const HTML_PARSE_ERROR_REGEX =
  /can't parse entities|unsupported start tag|unclosed/iu;
const HTML_TAG_REGEX = /<[^>]+>/gu;
const TRAILING_SLASHES_REGEX = /\/+$/u;

export interface TelegramClientOptions {
  readonly botToken: string;
  readonly apiBaseUrl?: string | undefined;
  readonly maxRetries?: number | undefined;
  readonly retryBaseDelayMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly sleep?:
    | ((ms: number, signal?: AbortSignal) => Promise<void>)
    | undefined;
}

export interface GetUpdatesParams {
  readonly offset?: number | undefined;
  readonly limit?: number | undefined;
  readonly timeout?: number | undefined;
  readonly allowedUpdates?: readonly string[] | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SendMessageParams {
  readonly chatId: number;
  readonly text: string;
  readonly parseMode?: TelegramParseMode | null | undefined;
  readonly isPreformattedHtml?: boolean | undefined;
  readonly disableNotification?: boolean | undefined;
  readonly replyToMessageId?: number | undefined;
  readonly replyMarkup?: TelegramReplyMarkup | undefined;
  readonly oversizeMode?: OversizeMode | undefined;
  readonly oversizeFilename?: string | undefined;
  readonly oversizeCaption?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface EditMessageTextParams {
  readonly chatId: number;
  readonly messageId: number;
  readonly text: string;
  readonly parseMode?: TelegramParseMode | null | undefined;
  readonly isPreformattedHtml?: boolean | undefined;
  readonly replyMarkup?: InlineKeyboardMarkup | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface EditMessageReplyMarkupParams {
  readonly chatId: number;
  readonly messageId: number;
  readonly replyMarkup?: InlineKeyboardMarkup | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AnswerCallbackQueryParams {
  readonly callbackQueryId: string;
  readonly text?: string | undefined;
  readonly showAlert?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SetMyCommandsParams {
  readonly commands: readonly TelegramBotCommand[];
  readonly scope?: TelegramBotCommandScope | undefined;
  readonly languageCode?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DeleteMyCommandsParams {
  readonly scope?: TelegramBotCommandScope | undefined;
  readonly languageCode?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface SetChatMenuButtonParams {
  readonly chatId?: number | undefined;
  readonly menuButton: TelegramMenuButton;
  readonly signal?: AbortSignal | undefined;
}

export type TelegramUploadInput =
  | {
      readonly path: string;
      readonly filename?: string | undefined;
      readonly mimeType?: string | undefined;
    }
  | {
      readonly buffer: Buffer | Uint8Array;
      readonly filename: string;
      readonly mimeType?: string | undefined;
    };

export interface SendMediaParams {
  readonly chatId: number;
  readonly file: TelegramUploadInput;
  readonly caption?: string | undefined;
  readonly parseMode?: TelegramParseMode | null | undefined;
  readonly disableNotification?: boolean | undefined;
  readonly replyToMessageId?: number | undefined;
  readonly replyMarkup?: InlineKeyboardMarkup | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DownloadedFile {
  readonly data: Buffer;
  readonly filePath: string;
  readonly fileSize?: number | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isTelegramApiResponse = <T>(
  value: unknown
): value is TelegramApiResponse<T> =>
  isRecord(value) && typeof value.ok === "boolean";

const isHtmlParseError = (error: unknown): boolean => {
  if (!(error instanceof TelegramApiError)) {
    return false;
  }
  return (
    error.statusCode === 400 && HTML_PARSE_ERROR_REGEX.test(error.description)
  );
};

const stripHtmlTags = (html: string): string =>
  html
    .replaceAll(HTML_TAG_REGEX, "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

const resolveUploadFile = async (
  input: TelegramUploadInput
): Promise<{
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly filename: string;
  readonly mimeType: string;
}> => {
  if ("path" in input) {
    const info = await stat(input.path);
    if (info.size > TELEGRAM_MAX_UPLOAD_BYTES) {
      throw createValidationError(
        `File exceeds Telegram's 50MB upload limit (${String(info.size)} bytes)`
      );
    }
    const raw = await readFile(input.path);
    const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
    bytes.set(raw);
    return {
      bytes,
      filename: input.filename ?? path.basename(input.path),
      mimeType: input.mimeType ?? "application/octet-stream",
    };
  }

  if (input.buffer.byteLength > TELEGRAM_MAX_UPLOAD_BYTES) {
    throw createValidationError(
      `Buffer exceeds Telegram's 50MB upload limit (${String(input.buffer.byteLength)} bytes)`
    );
  }

  const bytes = new Uint8Array(new ArrayBuffer(input.buffer.byteLength));
  bytes.set(input.buffer);
  return {
    bytes,
    filename: input.filename,
    mimeType: input.mimeType ?? "application/octet-stream",
  };
};

const computeMessageChunks = (
  text: string,
  isHtml: boolean,
  isPreformattedHtml: boolean
): string[] => {
  if (isHtml && isPreformattedHtml) {
    if (text.length <= TELEGRAM_MAX_MESSAGE_LENGTH) {
      return [text];
    }
    return chunkTextForTelegram(
      stripHtmlTags(text),
      TELEGRAM_MAX_MESSAGE_LENGTH,
      escapeHtml
    );
  }

  return chunkTextForTelegram(
    text,
    TELEGRAM_MAX_MESSAGE_LENGTH,
    isHtml ? escapeHtml : (segment) => segment
  );
};

export class TelegramClient {
  readonly #botToken: string;
  readonly #apiBaseUrl: string;
  readonly #maxRetries: number;
  readonly #retryBaseDelayMs: number;
  readonly #requestTimeoutMs: number;
  readonly #sleep:
    | ((ms: number, signal?: AbortSignal) => Promise<void>)
    | undefined;

  constructor(options: TelegramClientOptions) {
    if (options.botToken.trim().length === 0) {
      throw createValidationError("Telegram botToken cannot be empty");
    }
    this.#botToken = options.botToken.trim();
    this.#apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(
      TRAILING_SLASHES_REGEX,
      ""
    );
    this.#maxRetries = options.maxRetries ?? 3;
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 300;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#sleep = options.sleep;
  }

  async getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return await this.#callJson<TelegramUser>("getMe", {}, signal);
  }

  async getUpdates(params: GetUpdatesParams = {}): Promise<TelegramUpdate[]> {
    const payload: Record<string, unknown> = {};
    if (params.offset !== undefined) {
      payload.offset = params.offset;
    }
    if (params.limit !== undefined) {
      payload.limit = params.limit;
    }
    if (params.timeout !== undefined) {
      payload.timeout = params.timeout;
    }
    if (params.allowedUpdates !== undefined) {
      payload.allowed_updates = params.allowedUpdates;
    }

    const timeoutMs =
      params.timeout === undefined
        ? this.#requestTimeoutMs
        : (params.timeout + 15) * 1000;

    return await this.#callJson<TelegramUpdate[]>(
      "getUpdates",
      payload,
      params.signal,
      timeoutMs
    );
  }

  /**
   * Sends a message with automatic HTML-to-plain fallback and >4096 handling.
   * Returns all sent TelegramMessage objects (1 in the normal case, multiple when chunked).
   */
  async sendMessage(params: SendMessageParams): Promise<TelegramMessage[]> {
    const parseMode =
      params.parseMode === undefined ? "HTML" : params.parseMode;
    const isHtml = parseMode === "HTML";
    const isPreformattedHtml = params.isPreformattedHtml === true;

    const candidateLength =
      isHtml && !isPreformattedHtml
        ? escapeHtml(params.text).length
        : params.text.length;

    if (
      candidateLength > TELEGRAM_MAX_MESSAGE_LENGTH &&
      params.oversizeMode === "document"
    ) {
      const filename = params.oversizeFilename ?? "message.txt";
      const docMessage = await this.sendDocument({
        chatId: params.chatId,
        file: {
          buffer: Buffer.from(params.text, "utf-8"),
          filename,
          mimeType: "text/plain; charset=utf-8",
        },
        caption: params.oversizeCaption ?? OVERSIZE_DOCUMENT_CAPTION,
        parseMode: null,
        disableNotification: params.disableNotification,
        replyToMessageId: params.replyToMessageId,
        replyMarkup:
          params.replyMarkup !== undefined &&
          "inline_keyboard" in params.replyMarkup
            ? params.replyMarkup
            : undefined,
        signal: params.signal,
      });
      return [docMessage];
    }

    const chunks = computeMessageChunks(
      params.text,
      isHtml,
      isPreformattedHtml
    );

    const sendNextChunk = async (
      index: number,
      sent: TelegramMessage[]
    ): Promise<TelegramMessage[]> => {
      const chunk = chunks[index];
      if (chunk === undefined) {
        return sent;
      }
      const isLast = index === chunks.length - 1;
      const msg = await this.#sendSingleMessage({
        chatId: params.chatId,
        text: chunk,
        parseMode,
        disableNotification: params.disableNotification,
        replyToMessageId: index === 0 ? params.replyToMessageId : undefined,
        replyMarkup: isLast ? params.replyMarkup : undefined,
        signal: params.signal,
      });
      sent.push(msg);
      return await sendNextChunk(index + 1, sent);
    };

    return await sendNextChunk(0, []);
  }

  async editMessageText(
    params: EditMessageTextParams
  ): Promise<TelegramMessage | boolean> {
    const parseMode =
      params.parseMode === undefined ? "HTML" : params.parseMode;
    const isPreformattedHtml = params.isPreformattedHtml === true;
    const formattedText =
      parseMode === "HTML" && !isPreformattedHtml
        ? escapeHtml(params.text)
        : params.text;

    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: params.messageId,
      text: formattedText,
    };
    if (parseMode !== null) {
      payload.parse_mode = parseMode;
    }
    if (params.replyMarkup !== undefined) {
      payload.reply_markup = params.replyMarkup;
    }

    try {
      return await this.#callJson<TelegramMessage | boolean>(
        "editMessageText",
        payload,
        params.signal
      );
    } catch (error) {
      if (parseMode === "HTML" && isHtmlParseError(error)) {
        const plainPayload: Record<string, unknown> = {
          chat_id: params.chatId,
          message_id: params.messageId,
          text: isPreformattedHtml ? stripHtmlTags(params.text) : params.text,
        };
        if (params.replyMarkup !== undefined) {
          plainPayload.reply_markup = params.replyMarkup;
        }
        return await this.#callJson<TelegramMessage | boolean>(
          "editMessageText",
          plainPayload,
          params.signal
        );
      }
      throw error;
    }
  }

  async editMessageReplyMarkup(
    params: EditMessageReplyMarkupParams
  ): Promise<TelegramMessage | boolean> {
    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: params.messageId,
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    };
    return await this.#callJson<TelegramMessage | boolean>(
      "editMessageReplyMarkup",
      payload,
      params.signal
    );
  }

  async deleteMessage(
    chatId: number,
    messageId: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    return await this.#callJson<boolean>(
      "deleteMessage",
      { chat_id: chatId, message_id: messageId },
      signal
    );
  }

  async answerCallbackQuery(
    params: AnswerCallbackQueryParams
  ): Promise<boolean> {
    const payload: Record<string, unknown> = {
      callback_query_id: params.callbackQueryId,
    };
    if (params.text !== undefined) {
      payload.text = params.text;
    }
    if (params.showAlert !== undefined) {
      payload.show_alert = params.showAlert;
    }
    return await this.#callJson<boolean>(
      "answerCallbackQuery",
      payload,
      params.signal
    );
  }

  async setMyCommands(params: SetMyCommandsParams): Promise<boolean> {
    const payload: Record<string, unknown> = {
      commands: params.commands,
    };
    if (params.scope !== undefined) {
      payload.scope = params.scope;
    }
    if (params.languageCode !== undefined) {
      payload.language_code = params.languageCode;
    }
    return await this.#callJson<boolean>(
      "setMyCommands",
      payload,
      params.signal
    );
  }

  async deleteMyCommands(
    params: DeleteMyCommandsParams = {}
  ): Promise<boolean> {
    const payload: Record<string, unknown> = {};
    if (params.scope !== undefined) {
      payload.scope = params.scope;
    }
    if (params.languageCode !== undefined) {
      payload.language_code = params.languageCode;
    }
    return await this.#callJson<boolean>(
      "deleteMyCommands",
      payload,
      params.signal
    );
  }

  async setChatMenuButton(params: SetChatMenuButtonParams): Promise<boolean> {
    const payload: Record<string, unknown> = {
      menu_button: params.menuButton,
    };
    if (params.chatId !== undefined) {
      payload.chat_id = params.chatId;
    }
    return await this.#callJson<boolean>(
      "setChatMenuButton",
      payload,
      params.signal
    );
  }

  async sendPhoto(params: SendMediaParams): Promise<TelegramMessage> {
    return await this.#sendMedia("sendPhoto", "photo", params);
  }

  async sendDocument(params: SendMediaParams): Promise<TelegramMessage> {
    return await this.#sendMedia("sendDocument", "document", params);
  }

  async getFile(fileId: string, signal?: AbortSignal): Promise<TelegramFile> {
    return await this.#callJson<TelegramFile>(
      "getFile",
      { file_id: fileId },
      signal
    );
  }

  async downloadFile(
    fileId: string,
    signal?: AbortSignal
  ): Promise<DownloadedFile> {
    const meta = await this.getFile(fileId, signal);
    if (meta.file_path === undefined || meta.file_path.length === 0) {
      throw new TelegramApiError({
        method: "getFile",
        statusCode: 404,
        description: `Telegram did not return a file_path for file_id ${fileId}`,
      });
    }

    const fileUrl = `${this.#apiBaseUrl}/file/bot${this.#botToken}/${meta.file_path}`;
    const data = await withTelegramRetry(
      async () => {
        const response = await this.#fetchWithTimeout(
          fileUrl,
          { method: "GET" },
          signal,
          this.#requestTimeoutMs
        );
        if (!response.ok) {
          throw new TelegramApiError({
            method: "downloadFile",
            statusCode: response.status,
            description: `File download failed with HTTP ${String(response.status)}`,
          });
        }
        const arr = await response.arrayBuffer();
        return Buffer.from(arr);
      },
      {
        maxRetries: this.#maxRetries,
        baseDelayMs: this.#retryBaseDelayMs,
        signal,
        sleep: this.#sleep,
      }
    );

    return {
      data,
      filePath: meta.file_path,
      fileSize: meta.file_size,
    };
  }

  async #sendSingleMessage(params: {
    readonly chatId: number;
    readonly text: string;
    readonly parseMode: TelegramParseMode | null;
    readonly disableNotification?: boolean | undefined;
    readonly replyToMessageId?: number | undefined;
    readonly replyMarkup?: TelegramReplyMarkup | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<TelegramMessage> {
    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      text: params.text,
    };
    if (params.parseMode !== null) {
      payload.parse_mode = params.parseMode;
    }
    if (params.disableNotification === true) {
      payload.disable_notification = true;
    }
    if (params.replyToMessageId !== undefined) {
      payload.reply_to_message_id = params.replyToMessageId;
    }
    if (params.replyMarkup !== undefined) {
      payload.reply_markup = params.replyMarkup;
    }

    try {
      return await this.#callJson<TelegramMessage>(
        "sendMessage",
        payload,
        params.signal
      );
    } catch (error) {
      if (params.parseMode === "HTML" && isHtmlParseError(error)) {
        const plainPayload: Record<string, unknown> = {
          ...payload,
          text: stripHtmlTags(params.text),
        };
        delete plainPayload.parse_mode;
        return await this.#callJson<TelegramMessage>(
          "sendMessage",
          plainPayload,
          params.signal
        );
      }
      throw error;
    }
  }

  async #sendMedia(
    method: "sendPhoto" | "sendDocument",
    fieldName: "photo" | "document",
    params: SendMediaParams
  ): Promise<TelegramMessage> {
    const upload = await resolveUploadFile(params.file);
    const parseMode =
      params.parseMode === undefined ? "HTML" : params.parseMode;

    let captionToSend: string | undefined;
    let overflowRawText: string | undefined;
    if (params.caption !== undefined && params.caption.trim().length > 0) {
      if (parseMode === "HTML") {
        const { captionHtml, overflowRawText: overflow } =
          splitCaptionForTelegram(params.caption);
        captionToSend = captionHtml;
        overflowRawText = overflow;
      } else if (params.caption.length > 1024) {
        const head = sliceSafeUtf16(params.caption, 1023);
        captionToSend = `${head}…`;
        overflowRawText = params.caption.slice(head.length);
      } else {
        captionToSend = params.caption;
      }
    }

    const buildForm = (
      overrideParseMode: TelegramParseMode | null,
      overrideCaption?: string
    ) => {
      const form = new FormData();
      form.append("chat_id", String(params.chatId));
      const blob = new Blob([upload.bytes], { type: upload.mimeType });
      form.append(fieldName, blob, upload.filename);
      if (overrideCaption !== undefined && overrideCaption.length > 0) {
        form.append("caption", overrideCaption);
        if (overrideParseMode !== null) {
          form.append("parse_mode", overrideParseMode);
        }
      }
      if (params.disableNotification === true) {
        form.append("disable_notification", "true");
      }
      if (params.replyToMessageId !== undefined) {
        form.append("reply_to_message_id", String(params.replyToMessageId));
      }
      if (params.replyMarkup !== undefined) {
        form.append("reply_markup", JSON.stringify(params.replyMarkup));
      }
      return form;
    };

    let mediaMessage: TelegramMessage;
    try {
      mediaMessage = await this.#callMultipart<TelegramMessage>(
        method,
        () => buildForm(parseMode, captionToSend),
        params.signal
      );
    } catch (error) {
      if (
        parseMode === "HTML" &&
        captionToSend !== undefined &&
        isHtmlParseError(error)
      ) {
        mediaMessage = await this.#callMultipart<TelegramMessage>(
          method,
          () => buildForm(null, stripHtmlTags(captionToSend)),
          params.signal
        );
      } else {
        throw error;
      }
    }

    if (overflowRawText !== undefined && overflowRawText.length > 0) {
      await this.sendMessage({
        chatId: params.chatId,
        text: overflowRawText,
        parseMode,
        disableNotification: params.disableNotification,
        replyToMessageId: mediaMessage.message_id,
        signal: params.signal,
      });
    }

    return mediaMessage;
  }

  async #callJson<T>(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs: number = this.#requestTimeoutMs
  ): Promise<T> {
    const url = `${this.#apiBaseUrl}/bot${this.#botToken}/${method}`;
    return await withTelegramRetry(
      async () => {
        const response = await this.#fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
          signal,
          timeoutMs
        );
        return await this.#parseTelegramResponse<T>(method, response);
      },
      {
        maxRetries: this.#maxRetries,
        baseDelayMs: this.#retryBaseDelayMs,
        signal,
        sleep: this.#sleep,
      }
    );
  }

  async #callMultipart<T>(
    method: string,
    formFactory: () => FormData,
    signal?: AbortSignal
  ): Promise<T> {
    const url = `${this.#apiBaseUrl}/bot${this.#botToken}/${method}`;
    return await withTelegramRetry(
      async () => {
        const response = await this.#fetchWithTimeout(
          url,
          {
            method: "POST",
            body: formFactory(),
          },
          signal,
          Math.max(this.#requestTimeoutMs, 60_000)
        );
        return await this.#parseTelegramResponse<T>(method, response);
      },
      {
        maxRetries: this.#maxRetries,
        baseDelayMs: this.#retryBaseDelayMs,
        signal,
        sleep: this.#sleep,
      }
    );
  }

  async #fetchWithTimeout(
    url: string,
    init: RequestInit,
    externalSignal: AbortSignal | undefined,
    timeoutMs: number
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal =
      externalSignal === undefined
        ? timeoutSignal
        : AbortSignal.any([externalSignal, timeoutSignal]);

    try {
      return await fetch(url, { ...init, signal: combinedSignal });
    } catch (error) {
      if (error instanceof Error) {
        const safeMessage = redactSecrets(error.message, [this.#botToken]);
        const safeError = new Error(safeMessage, { cause: error });
        safeError.name = error.name;
        throw safeError;
      }
      throw error;
    }
  }

  async #parseTelegramResponse<T>(
    method: string,
    response: Response
  ): Promise<T> {
    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new TelegramApiError({
        method,
        statusCode: response.status,
        description: `Invalid JSON response (HTTP ${String(response.status)})`,
      });
    }

    if (!isTelegramApiResponse<T>(rawJson)) {
      throw new TelegramApiError({
        method,
        statusCode: response.status,
        description: `Malformed Telegram response (HTTP ${String(response.status)})`,
      });
    }

    if (rawJson.ok) {
      return rawJson.result;
    }

    const details = {
      method,
      statusCode: response.status,
      errorCode: rawJson.error_code,
      description: redactSecrets(rawJson.description, [this.#botToken]),
      retryAfterSeconds: rawJson.parameters?.retry_after,
    };

    if (response.status === 429 || rawJson.error_code === 429) {
      throw new TelegramApiError(details, "TELEGRAM_RATE_LIMIT");
    }
    if (response.status === 409 || rawJson.error_code === 409) {
      throw new TelegramApiError(details, "TELEGRAM_CONFLICT");
    }

    throw new TelegramApiError(details);
  }
}
