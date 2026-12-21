export type ReplyMatcher =
  | string
  | readonly string[]
  | RegExp
  | ((text: string, value?: string | null) => boolean);

export interface MatchOptions {
  readonly caseSensitive?: boolean | undefined;
}

const normalizeText = (value: string, caseSensitive: boolean): string => {
  const trimmed = value.trim();
  return caseSensitive ? trimmed : trimmed.toLowerCase();
};

/**
 * Tests whether a reply text (or button value) satisfies a matcher.
 * Returns `true` when no matcher is provided.
 */
export const matchesReply = (
  text: string | null | undefined,
  matcher: ReplyMatcher | undefined,
  options?: {
    readonly value?: string | null | undefined;
    readonly caseSensitive?: boolean | undefined;
  }
): boolean => {
  if (matcher === undefined) {
    return true;
  }

  const rawText = text ?? "";
  const rawValue = options?.value ?? null;
  const caseSensitive = options?.caseSensitive ?? false;

  if (typeof matcher === "function") {
    return matcher(rawText, rawValue);
  }

  if (matcher instanceof RegExp) {
    // Reset lastIndex for stateful global/sticky regexes
    matcher.lastIndex = 0;
    if (matcher.test(rawText)) {
      return true;
    }
    if (rawValue !== null) {
      matcher.lastIndex = 0;
      return matcher.test(rawValue);
    }
    return false;
  }

  const candidates = typeof matcher === "string" ? [matcher] : [...matcher];

  const normalizedText = normalizeText(rawText, caseSensitive);
  const normalizedValue =
    rawValue === null ? null : normalizeText(rawValue, caseSensitive);

  return candidates.some((candidate) => {
    const target = normalizeText(candidate, caseSensitive);
    return normalizedText === target || normalizedValue === target;
  });
};
