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
