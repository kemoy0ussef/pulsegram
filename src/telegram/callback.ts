import { createValidationError } from "../core/errors.js";
import type { PromptButton } from "../core/types.js";
import type { InlineKeyboardButton, InlineKeyboardMarkup } from "./types.js";

export const TELEGRAM_MAX_CALLBACK_BYTES = 64;
const CALLBACK_PREFIX = "pg";
const SHORT_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;
const DIGITS_PATTERN = /^\d+$/u;

export interface ParsedCallbackData {
  readonly shortId: string;
  readonly index: number;
}

/**
 * Encodes a prompt callback payload as `pg:<shortId>:<idx>` guaranteed <= 64 UTF-8 bytes.
 */
export const encodeCallbackData = (shortId: string, index: number): string => {
  if (!SHORT_ID_PATTERN.test(shortId)) {
    throw createValidationError(
      `Invalid prompt shortId "${shortId}": must match ${SHORT_ID_PATTERN.source}`
    );
  }
  if (!Number.isSafeInteger(index) || index < 0) {
    throw createValidationError(
      `Invalid button index ${String(index)}: must be a non-negative integer`
    );
  }

  const encoded = `${CALLBACK_PREFIX}:${shortId}:${String(index)}`;
  const byteLength = Buffer.byteLength(encoded, "utf-8");
  if (byteLength > TELEGRAM_MAX_CALLBACK_BYTES) {
    throw createValidationError(
      `Encoded callback_data exceeds Telegram's ${String(TELEGRAM_MAX_CALLBACK_BYTES)}-byte limit (${String(byteLength)} bytes)`
    );
  }

  return encoded;
};

/**
 * Decodes a `pg:<shortId>:<idx>` callback payload, or returns null if unrecognized.
 */
export const decodeCallbackData = (data: string): ParsedCallbackData | null => {
  const parts = data.split(":");
  if (parts.length !== 3) {
    return null;
  }

  const [prefix, shortId, indexStr] = parts;
  if (
    prefix !== CALLBACK_PREFIX ||
    shortId === undefined ||
    indexStr === undefined ||
    !SHORT_ID_PATTERN.test(shortId) ||
    !DIGITS_PATTERN.test(indexStr)
  ) {
    return null;
  }

  const index = Math.trunc(Number(indexStr));
  if (!Number.isSafeInteger(index) || index < 0) {
    return null;
  }

  return { shortId, index };
};

/**
 * Builds an inline keyboard markup from PromptButtons with <= 64-byte callback_data.
 */
export const buildInlineKeyboard = (
  shortId: string,
  buttons: readonly PromptButton[],
  columns = 2
): InlineKeyboardMarkup => {
  const safeColumns = Math.max(1, Math.min(8, Math.floor(columns)));
  const rows: InlineKeyboardButton[][] = [];

  for (let i = 0; i < buttons.length; i += safeColumns) {
    const slice = buttons.slice(i, i + safeColumns);
    const row: InlineKeyboardButton[] = slice.map((btn, offset) => ({
      text: btn.label,
      callback_data: encodeCallbackData(shortId, i + offset),
    }));
    rows.push(row);
  }

  return { inline_keyboard: rows };
};

const COMMAND_CALLBACK_PREFIX = "pgcmd";
const DURATION_ARG_PATTERN = /^\d+[smhd]$/iu;
const ALLOWED_HISTORY_COUNTS = new Set([5, 10, 20]);

export type CommandCallbackAction =
  | { readonly kind: "status" }
  | { readonly kind: "pending" }
  | { readonly kind: "cancel"; readonly shortId: string }
  | { readonly kind: "cancel_all" }
  | { readonly kind: "mute"; readonly duration: string }
  | { readonly kind: "unmute" }
  | { readonly kind: "history"; readonly count: number }
  | { readonly kind: "leave_yes" }
  | { readonly kind: "leave_cancel" }
  | { readonly kind: "subs" }
  | { readonly kind: "rmsub"; readonly userId: number }
  | { readonly kind: "rmsub_yes"; readonly userId: number }
  | { readonly kind: "pwd_cancel" };

const serializeCommandCallback = (action: CommandCallbackAction): string => {
  switch (action.kind) {
    case "status":
    case "pending":
    case "cancel_all":
    case "unmute":
    case "leave_yes":
    case "leave_cancel":
    case "subs":
    case "pwd_cancel": {
      return `${COMMAND_CALLBACK_PREFIX}:${action.kind}`;
    }
    case "cancel": {
      if (!SHORT_ID_PATTERN.test(action.shortId)) {
        throw createValidationError(
          `Invalid prompt shortId "${action.shortId}" for command callback`
        );
      }
      return `${COMMAND_CALLBACK_PREFIX}:cancel:${action.shortId}`;
    }
    case "mute": {
      if (!DURATION_ARG_PATTERN.test(action.duration)) {
        throw createValidationError(
          `Invalid mute duration "${action.duration}" for command callback`
        );
      }
      return `${COMMAND_CALLBACK_PREFIX}:mute:${action.duration.toLowerCase()}`;
    }
    case "history": {
      if (!Number.isSafeInteger(action.count) || action.count <= 0) {
        throw createValidationError(
          `Invalid history count ${String(action.count)} for command callback`
        );
      }
      return `${COMMAND_CALLBACK_PREFIX}:history:${String(action.count)}`;
    }
    case "rmsub":
    case "rmsub_yes": {
      if (!Number.isSafeInteger(action.userId) || action.userId <= 0) {
        throw createValidationError(
          `Invalid userId ${String(action.userId)} for command callback`
        );
      }
      return `${COMMAND_CALLBACK_PREFIX}:${action.kind}:${String(action.userId)}`;
    }
    default: {
      throw createValidationError("Unsupported command callback action");
    }
  }
};

/**
 * Encodes a bot menu/sub-menu inline button action as `pgcmd:...` guaranteed <= 64 UTF-8 bytes.
 */
export const encodeCommandCallback = (
  action: CommandCallbackAction
): string => {
  const encoded = serializeCommandCallback(action);
  const byteLength = Buffer.byteLength(encoded, "utf-8");
  if (byteLength > TELEGRAM_MAX_CALLBACK_BYTES) {
    throw createValidationError(
      `Encoded command callback_data exceeds Telegram's ${String(TELEGRAM_MAX_CALLBACK_BYTES)}-byte limit (${String(byteLength)} bytes)`
    );
  }
  return encoded;
};

const decodeTwoPartCommandCallback = (
  kind: string
): CommandCallbackAction | null => {
  switch (kind) {
    case "status": {
      return { kind: "status" };
    }
    case "pending": {
      return { kind: "pending" };
    }
    case "cancel_all": {
      return { kind: "cancel_all" };
    }
    case "unmute": {
      return { kind: "unmute" };
    }
    case "leave_yes": {
      return { kind: "leave_yes" };
    }
    case "leave_cancel": {
      return { kind: "leave_cancel" };
    }
    case "subs": {
      return { kind: "subs" };
    }
    case "pwd_cancel": {
      return { kind: "pwd_cancel" };
    }
    default: {
      return null;
    }
  }
};

const decodeThreePartCommandCallback = (
  kind: string,
  arg: string
): CommandCallbackAction | null => {
  if (kind === "cancel" && SHORT_ID_PATTERN.test(arg)) {
    return { kind: "cancel", shortId: arg };
  }
  if (kind === "mute" && DURATION_ARG_PATTERN.test(arg)) {
    return { kind: "mute", duration: arg.toLowerCase() };
  }
  if (kind === "history" && DIGITS_PATTERN.test(arg)) {
    const count = Math.trunc(Number(arg));
    if (ALLOWED_HISTORY_COUNTS.has(count)) {
      return { kind: "history", count };
    }
  }
  if ((kind === "rmsub" || kind === "rmsub_yes") && DIGITS_PATTERN.test(arg)) {
    const userId = Math.trunc(Number(arg));
    if (Number.isSafeInteger(userId) && userId > 0) {
      return { kind, userId };
    }
  }
  return null;
};

/**
 * Decodes a `pgcmd:...` inline button payload, or returns null if unrecognized.
 */
export const decodeCommandCallback = (
  data: string
): CommandCallbackAction | null => {
  const parts = data.split(":");
  if (parts[0] !== COMMAND_CALLBACK_PREFIX) {
    return null;
  }

  if (parts.length === 2 && parts[1] !== undefined) {
    return decodeTwoPartCommandCallback(parts[1]);
  }

  if (parts.length === 3 && parts[1] !== undefined && parts[2] !== undefined) {
    return decodeThreePartCommandCallback(parts[1], parts[2]);
  }

  return null;
};

export const EXTENSION_CALLBACK_PREFIX = "pgext";
export const EXTENSION_ACTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u;

export interface ParsedExtensionCallback {
  readonly actionId: string;
  readonly payload?: string | undefined;
}

/**
 * Encodes a bot extension inline action payload as `pgext:<actionId>` or `pgext:<actionId>:<payload>`
 * guaranteed <= 64 UTF-8 bytes.
 */
export const encodeExtensionCallback = (
  actionId: string,
  payload?: string
): string => {
  if (!EXTENSION_ACTION_ID_PATTERN.test(actionId)) {
    throw createValidationError(
      `Invalid extension actionId "${actionId}": must match ${EXTENSION_ACTION_ID_PATTERN.source}`
    );
  }

  const encoded =
    payload === undefined || payload.length === 0
      ? `${EXTENSION_CALLBACK_PREFIX}:${actionId}`
      : `${EXTENSION_CALLBACK_PREFIX}:${actionId}:${payload}`;
  const byteLength = Buffer.byteLength(encoded, "utf-8");
  if (byteLength > TELEGRAM_MAX_CALLBACK_BYTES) {
    throw createValidationError(
      `Encoded extension callback_data exceeds Telegram's ${String(TELEGRAM_MAX_CALLBACK_BYTES)}-byte limit (${String(byteLength)} bytes)`
    );
  }

  return encoded;
};

/**
 * Decodes a `pgext:<actionId>[:<payload>]` inline button payload, or returns null if unrecognized.
 * Payload itself may contain colons.
 */
export const decodeExtensionCallback = (
  data: string
): ParsedExtensionCallback | null => {
  const prefix = `${EXTENSION_CALLBACK_PREFIX}:`;
  if (!data.startsWith(prefix)) {
    return null;
  }

  const rest = data.slice(prefix.length);
  const colonIndex = rest.indexOf(":");
  if (colonIndex === -1) {
    if (!EXTENSION_ACTION_ID_PATTERN.test(rest)) {
      return null;
    }
    return { actionId: rest };
  }

  const actionId = rest.slice(0, colonIndex);
  if (!EXTENSION_ACTION_ID_PATTERN.test(actionId)) {
    return null;
  }

  const payload = rest.slice(colonIndex + 1);
  if (payload.length === 0) {
    return { actionId };
  }

  return { actionId, payload };
};
