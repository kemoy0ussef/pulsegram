export type PulsegramErrorCode =
  | "AUTH_ERROR"
  | "CONFIG_ERROR"
  | "HUB_UNAVAILABLE"
  | "TELEGRAM_API_ERROR"
  | "TELEGRAM_CONFLICT"
  | "TELEGRAM_RATE_LIMIT"
  | "TIMEOUT"
  | "VALIDATION_ERROR";

export class PulsegramError extends Error {
  readonly code: PulsegramErrorCode;

  constructor(
    code: PulsegramErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "PulsegramError";
    this.code = code;
  }
}

export const createConfigError = (
  message: string,
  options?: ErrorOptions
): PulsegramError => new PulsegramError("CONFIG_ERROR", message, options);

export const createAuthError = (
  message: string,
  options?: ErrorOptions
): PulsegramError => new PulsegramError("AUTH_ERROR", message, options);

export const createValidationError = (
  message: string,
  options?: ErrorOptions
): PulsegramError => new PulsegramError("VALIDATION_ERROR", message, options);

export const createTimeoutError = (
  message: string,
  options?: ErrorOptions
): PulsegramError => new PulsegramError("TIMEOUT", message, options);

export const createHubUnavailableError = (
  message: string,
  options?: ErrorOptions
): PulsegramError => new PulsegramError("HUB_UNAVAILABLE", message, options);
