import { createValidationError } from "./errors.js";

const DURATION_PART_REGEX = /(?<amount>\d+(?:\.\d+)?)\s*(?<unit>ms|s|m|h|d)/giu;
const FULL_DURATION_REGEX = /^\s*(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h|d)\s*)+$/iu;
const DIGITS_ONLY_REGEX = /^\d+$/u;

const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/**
 * Parses a duration string (e.g. "30s", "5m", "1h30m", "250ms", "2d") or numeric milliseconds.
 */
export const parseDuration = (input: string | number): number => {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw createValidationError(
        `Invalid duration: expected non-negative finite number, received ${String(input)}`
      );
    }
    return Math.round(input);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw createValidationError("Duration string cannot be empty");
  }

  if (DIGITS_ONLY_REGEX.test(trimmed)) {
    return Math.trunc(Number(trimmed));
  }

  if (!FULL_DURATION_REGEX.test(trimmed)) {
    throw createValidationError(
      `Invalid duration format "${input}". Examples: "30s", "5m", "1h30m", "2d".`
    );
  }

  let totalMs = 0;
  for (const match of trimmed.matchAll(DURATION_PART_REGEX)) {
    const amountStr = match.groups?.amount;
    const unitStr = match.groups?.unit?.toLowerCase();
    if (amountStr === undefined || unitStr === undefined) {
      continue;
    }
    const multiplier = UNIT_MS[unitStr];
    if (multiplier === undefined) {
      throw createValidationError(`Unsupported duration unit "${unitStr}"`);
    }
    totalMs += Number(amountStr) * multiplier;
  }

  if (!Number.isFinite(totalMs) || totalMs < 0) {
    throw createValidationError(`Invalid duration value "${input}"`);
  }

  return Math.round(totalMs);
};

/**
 * Formats a millisecond duration into a concise human-readable string.
 */
export const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms < 0) {
    return "0ms";
  }

  const rounded = Math.round(ms);
  if (rounded < 1000) {
    return `${String(rounded)}ms`;
  }

  const parts: string[] = [];
  let remaining = rounded;

  const days = Math.floor(remaining / 86_400_000);
  if (days > 0) {
    parts.push(`${String(days)}d`);
    remaining %= 86_400_000;
  }

  const hours = Math.floor(remaining / 3_600_000);
  if (hours > 0) {
    parts.push(`${String(hours)}h`);
    remaining %= 3_600_000;
  }

  const minutes = Math.floor(remaining / 60_000);
  if (minutes > 0) {
    parts.push(`${String(minutes)}m`);
    remaining %= 60_000;
  }

  const seconds = Math.floor(remaining / 1000);
  if (seconds > 0 || parts.length === 0) {
    parts.push(`${String(seconds)}s`);
  }

  return parts.join("");
};
