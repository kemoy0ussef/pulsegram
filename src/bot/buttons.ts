import { createValidationError } from "../core/errors.js";
import { encodeExtensionCallback } from "../telegram/callback.js";
import type {
  InlineKeyboardButton,
  InlineKeyboardMarkup,
} from "../telegram/types.js";

export const MAX_INLINE_BUTTON_LABEL_LENGTH = 64;
export const MAX_INLINE_BUTTONS_PER_ROW = 8;
export const MAX_INLINE_BUTTONS_TOTAL = 100;

export type InlineButtonSpec =
  | {
      readonly kind: "action";
      readonly label: string;
      readonly actionId: string;
      readonly payload?: string | undefined;
    }
  | {
      readonly kind: "url";
      readonly label: string;
      readonly url: string;
    };

const validateButtonLabel = (label: string): string => {
  const trimmed = label.trim();
  if (trimmed.length === 0) {
    throw createValidationError("Inline button label must be non-empty");
  }
  if (trimmed.length > MAX_INLINE_BUTTON_LABEL_LENGTH) {
    throw createValidationError(
      `Inline button label exceeds maximum length of ${String(MAX_INLINE_BUTTON_LABEL_LENGTH)} characters`
    );
  }
  return trimmed;
};

const validateButtonUrl = (url: string): string => {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw createValidationError(`Invalid inline button URL "${url}"`, {
      cause: error,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createValidationError(
      `Inline button URL must use http: or https: protocol (got "${parsed.protocol}")`
    );
  }
  return trimmed;
};

export const inlineButton = {
  action(
    label: string,
    actionId: string,
    payload?: string
  ): Extract<InlineButtonSpec, { readonly kind: "action" }> {
    const validLabel = validateButtonLabel(label);
    encodeExtensionCallback(actionId, payload);
    return payload === undefined
      ? { kind: "action", label: validLabel, actionId }
      : { kind: "action", label: validLabel, actionId, payload };
  },
  url(
    label: string,
    url: string
  ): Extract<InlineButtonSpec, { readonly kind: "url" }> {
    const validLabel = validateButtonLabel(label);
    const validUrl = validateButtonUrl(url);
    return { kind: "url", label: validLabel, url: validUrl };
  },
} as const;

const toTelegramInlineButton = (
  spec: InlineButtonSpec
): InlineKeyboardButton => {
  const validLabel = validateButtonLabel(spec.label);
  if (spec.kind === "action") {
    const callbackData = encodeExtensionCallback(spec.actionId, spec.payload);
    return { text: validLabel, callback_data: callbackData };
  }
  if (spec.kind === "url") {
    const validUrl = validateButtonUrl(spec.url);
    return { text: validLabel, url: validUrl };
  }
  throw createValidationError("Unsupported inline button kind");
};

export const buildCustomInlineKeyboard = (
  rows: readonly (readonly InlineButtonSpec[])[]
): InlineKeyboardMarkup => {
  if (rows.length === 0) {
    throw createValidationError(
      "Inline keyboard must contain at least one row"
    );
  }

  let totalButtons = 0;
  const inlineKeyboard: InlineKeyboardButton[][] = [];

  for (const [rowIndex, row] of rows.entries()) {
    if (row.length === 0) {
      throw createValidationError(
        `Inline keyboard row ${String(rowIndex)} must not be empty`
      );
    }
    if (row.length > MAX_INLINE_BUTTONS_PER_ROW) {
      throw createValidationError(
        `Inline keyboard row ${String(rowIndex)} exceeds maximum of ${String(MAX_INLINE_BUTTONS_PER_ROW)} buttons`
      );
    }

    totalButtons += row.length;
    if (totalButtons > MAX_INLINE_BUTTONS_TOTAL) {
      throw createValidationError(
        `Inline keyboard exceeds maximum of ${String(MAX_INLINE_BUTTONS_TOTAL)} total buttons`
      );
    }

    inlineKeyboard.push(row.map((spec) => toTelegramInlineButton(spec)));
  }

  return { inline_keyboard: inlineKeyboard };
};
