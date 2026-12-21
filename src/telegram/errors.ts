import { PulsegramError } from "../core/errors.js";

export type TelegramErrorCode =
  | "TELEGRAM_API_ERROR"
  | "TELEGRAM_CONFLICT"
  | "TELEGRAM_RATE_LIMIT";

export interface TelegramApiErrorDetails {
  readonly method: string;
  readonly statusCode: number;
  readonly errorCode?: number | undefined;
  readonly description: string;
  readonly retryAfterSeconds?: number | undefined;
}

export class TelegramApiError extends PulsegramError {
  readonly method: string;
  readonly statusCode: number;
  readonly errorCode: number | undefined;
  readonly description: string;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    details: TelegramApiErrorDetails,
    code: TelegramErrorCode = "TELEGRAM_API_ERROR",
    options?: ErrorOptions
  ) {
    const suffix =
      details.errorCode === undefined ? "" : ` (${String(details.errorCode)})`;
    super(
      code,
      `Telegram API ${details.method} failed with HTTP ${String(details.statusCode)}${suffix}: ${details.description}`,
      options
    );
    this.name = "TelegramApiError";
    this.method = details.method;
    this.statusCode = details.statusCode;
    this.errorCode = details.errorCode;
    this.description = details.description;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

export const isTelegramConflictError = (
  error: unknown
): error is TelegramApiError =>
  error instanceof TelegramApiError && error.code === "TELEGRAM_CONFLICT";

export const isTelegramRateLimitError = (
  error: unknown
): error is TelegramApiError =>
  error instanceof TelegramApiError && error.code === "TELEGRAM_RATE_LIMIT";
