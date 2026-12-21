import { setTimeout as delay } from "node:timers/promises";

import {
  isTelegramConflictError,
  isTelegramRateLimitError,
  TelegramApiError,
} from "./errors.js";

export interface RetryOptions {
  readonly maxRetries?: number | undefined;
  readonly baseDelayMs?: number | undefined;
  readonly maxDelayMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sleep?:
    | ((ms: number, signal?: AbortSignal) => Promise<void>)
    | undefined;
  readonly random?: (() => number) | undefined;
}

export const abortableSleep = async (
  ms: number,
  signal?: AbortSignal
): Promise<void> => {
  if (ms <= 0) {
    return;
  }
  await delay(ms, undefined, signal === undefined ? undefined : { signal });
};

const isRetryableError = (error: unknown): boolean => {
  if (isTelegramConflictError(error)) {
    return false;
  }
  if (isTelegramRateLimitError(error)) {
    return true;
  }
  if (error instanceof TelegramApiError) {
    return error.statusCode >= 500 && error.statusCode < 600;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return false;
  }
  return error instanceof Error;
};

const computeRetryDelayMs = (
  error: unknown,
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  randomFn: () => number
): number => {
  if (
    isTelegramRateLimitError(error) &&
    error.retryAfterSeconds !== undefined
  ) {
    return Math.max(0, error.retryAfterSeconds * 1000);
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitter = Math.floor(exp * 0.25 * randomFn());
  return exp + jitter;
};

/**
 * Executes an async operation with retries on 429 (honoring retry_after) and transient 5xx/network errors.
 */
export const withTelegramRetry = async <T>(
  operation: () => Promise<T>,
  options?: RetryOptions
): Promise<T> => {
  const maxRetries = options?.maxRetries ?? 3;
  const baseDelayMs = options?.baseDelayMs ?? 300;
  const maxDelayMs = options?.maxDelayMs ?? 15_000;
  const sleepFn = options?.sleep ?? abortableSleep;
  const randomFn = options?.random ?? Math.random;
  const signal = options?.signal;

  const executeAttempt = async (attempt: number): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (
        signal?.aborted === true ||
        attempt >= maxRetries ||
        !isRetryableError(error)
      ) {
        throw error;
      }

      const delayMs = computeRetryDelayMs(
        error,
        attempt,
        baseDelayMs,
        maxDelayMs,
        randomFn
      );
      await sleepFn(delayMs, signal);
      return await executeAttempt(attempt + 1);
    }
  };

  return await executeAttempt(0);
};
