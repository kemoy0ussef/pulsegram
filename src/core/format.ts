import type { AlertLevel } from "./types.js";

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;
export const TELEGRAM_MAX_CAPTION_LENGTH = 1024;

const LEADING_NEWLINES_REGEX = /^\n+/u;
const MIN_INLINE_BODY_BUDGET = 128;

const SEVERITY_BADGE: Readonly<Record<AlertLevel, string>> = {
  info: "ℹ️",
  success: "✅",
  warn: "⚠️",
  error: "❌",
  critical: "🚨",
};

const SEVERITY_LABEL: Readonly<Record<AlertLevel, string>> = {
  info: "معلومة",
  success: "تمام",
  warn: "تحذير",
  error: "خطأ",
  critical: "عاجل",
};

const formatSuppressedCountText = (count: number): string =>
  count === 1
    ? "(+1 إشعار مكرر تم تجاهله مؤقتاً)"
    : `(+${String(count)} إشعارات مكررة تم تجاهلها مؤقتاً)`;

/**
 * Escapes text for Telegram's HTML parse_mode.
 */
export const escapeHtml = (input: string): string =>
  input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const isHighSurrogate = (code: number | undefined): boolean =>
  code !== undefined && code >= 0xd8_00 && code <= 0xdb_ff;

/**
 * Slices a string to at most `maxUnits` UTF-16 code units without splitting
 * a surrogate pair (e.g. an emoji) at the cut boundary.
 */
export const sliceSafeUtf16 = (text: string, maxUnits: number): string => {
  if (maxUnits <= 0) {
    return "";
  }
  if (text.length <= maxUnits) {
    return text;
  }
  // oxlint-disable-next-line unicorn/prefer-code-point -- must inspect raw UTF-16 code unit to detect a trailing high surrogate
  const end = isHighSurrogate(text.charCodeAt(maxUnits - 1))
    ? maxUnits - 1
    : maxUnits;
  return text.slice(0, end);
};

const findBestRawSplitIndex = (
  text: string,
  maxLength: number,
  transform: (segment: string) => string
): number => {
  let low = 1;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (transform(text.slice(0, mid)).length <= maxLength) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  const maxRawIndex = low;
  const candidate = text.slice(0, maxRawIndex);

  const minPreferred = Math.floor(maxRawIndex * 0.5);
  const paraBreak = candidate.lastIndexOf("\n\n");
  if (paraBreak >= minPreferred) {
    return paraBreak + 2;
  }

  const lineBreak = candidate.lastIndexOf("\n");
  if (lineBreak >= minPreferred) {
    return lineBreak + 1;
  }

  const spaceBreak = candidate.lastIndexOf(" ");
  if (spaceBreak >= minPreferred) {
    return spaceBreak + 1;
  }

  if (
    maxRawIndex > 1 &&
    maxRawIndex < text.length &&
    // oxlint-disable-next-line unicorn/prefer-code-point -- must inspect raw UTF-16 code unit; codePointAt decodes valid pairs past 0xDBFF
    isHighSurrogate(text.charCodeAt(maxRawIndex - 1))
  ) {
    return maxRawIndex - 1;
  }

  return maxRawIndex;
};

/**
 * Splits raw text into chunks such that each chunk, after applying `transform`
 * (defaults to `escapeHtml`), does not exceed `maxLength`.
 * Splits preferentially on paragraph breaks (`\n\n`), then line breaks (`\n`),
 * then whitespace, and finally code points—never slicing mid-HTML-tag or mid-entity.
 */
export const chunkTextForTelegram = (
  rawText: string,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH,
  transform: (segment: string) => string = escapeHtml
): string[] => {
  if (maxLength <= 0) {
    return [];
  }

  const normalized = rawText.replaceAll("\r\n", "\n");
  if (normalized.length === 0) {
    return [""];
  }

  if (transform(normalized).length <= maxLength) {
    return [transform(normalized)];
  }

  const rawChunks: string[] = [];
  let remaining = normalized;

  while (remaining.length > 0) {
    if (transform(remaining).length <= maxLength) {
      rawChunks.push(remaining);
      break;
    }

    const sliceLen = findBestRawSplitIndex(remaining, maxLength, transform);
    const piece = remaining.slice(0, sliceLen);
    rawChunks.push(piece.trimEnd());
    remaining = remaining.slice(sliceLen).replace(LEADING_NEWLINES_REGEX, "");
  }

  return rawChunks.filter((c) => c.length > 0).map((c) => transform(c));
};

export interface AlertFormatInput {
  readonly text: string;
  readonly level?: AlertLevel | undefined;
  readonly title?: string | undefined;
  readonly source?: string | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly suppressedCount?: number | undefined;
}

const buildHeaderChunks = (
  input: AlertFormatInput,
  maxLength: number
): string[] => {
  const lines: string[] = [];
  const trimmedTitle = input.title?.trim() ?? "";
  const trimmedSource = input.source?.trim() ?? "";

  if (input.level !== undefined) {
    const badge = SEVERITY_BADGE[input.level];
    const label = SEVERITY_LABEL[input.level];
    const prefix =
      trimmedTitle.length > 0
        ? `${badge} <b>${label} — `
        : `${badge} <b>${label}`;
    const suffix = "</b>";
    if (trimmedTitle.length === 0) {
      lines.push(`${prefix}${suffix}`);
    } else {
      const fullLine = `${prefix}${escapeHtml(trimmedTitle)}${suffix}`;
      if (fullLine.length <= maxLength) {
        lines.push(fullLine);
      } else {
        const titleBudget = Math.max(
          16,
          maxLength - prefix.length - suffix.length
        );
        const titleParts = chunkTextForTelegram(
          trimmedTitle,
          titleBudget,
          escapeHtml
        );
        for (let i = 0; i < titleParts.length; i += 1) {
          const part = titleParts[i];
          if (part !== undefined) {
            lines.push(
              i === 0 ? `${prefix}${part}${suffix}` : `<b>${part}</b>`
            );
          }
        }
      }
    }
  } else if (trimmedTitle.length > 0) {
    const fullLine = `<b>${escapeHtml(trimmedTitle)}</b>`;
    if (fullLine.length <= maxLength) {
      lines.push(fullLine);
    } else {
      const titleParts = chunkTextForTelegram(
        trimmedTitle,
        Math.max(16, maxLength - 7),
        escapeHtml
      );
      for (const part of titleParts) {
        lines.push(`<b>${part}</b>`);
      }
    }
  }

  if (trimmedSource.length > 0) {
    const sourcePrefix = "<i>المصدر: ";
    const sourceSuffix = "</i>";
    const sourceLine = `${sourcePrefix}${escapeHtml(trimmedSource)}${sourceSuffix}`;
    if (sourceLine.length <= maxLength) {
      lines.push(sourceLine);
    } else {
      const sourceParts = chunkTextForTelegram(
        trimmedSource,
        Math.max(16, maxLength - sourcePrefix.length - sourceSuffix.length),
        escapeHtml
      );
      for (let i = 0; i < sourceParts.length; i += 1) {
        const part = sourceParts[i];
        if (part !== undefined) {
          lines.push(
            i === 0 ? `${sourcePrefix}${part}${sourceSuffix}` : `<i>${part}</i>`
          );
        }
      }
    }
  }

  return groupHtmlLines(lines, "\n", maxLength);
};

const groupHtmlLines = (
  lines: readonly string[],
  separator: string,
  maxLength: number
): string[] => {
  const grouped: string[] = [];
  let current = "";
  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    if (current.length === 0) {
      current = line;
    } else if (current.length + separator.length + line.length <= maxLength) {
      current = `${current}${separator}${line}`;
    } else {
      grouped.push(current);
      current = line;
    }
  }
  if (current.length > 0) {
    grouped.push(current);
  }
  return grouped;
};

const buildFieldLines = (
  key: string,
  value: string,
  maxLength: number
): string[] => {
  const escapedKey = escapeHtml(key);
  const fullLine = `• <b>${escapedKey}:</b> <code>${escapeHtml(value)}</code>`;
  if (fullLine.length <= maxLength) {
    return [fullLine];
  }

  const prefix = `• <b>${escapedKey}:</b> <code>`;
  const suffix = "</code>";
  const firstBudget = maxLength - prefix.length - suffix.length;
  if (firstBudget >= 32) {
    const parts = chunkTextForTelegram(value, firstBudget, escapeHtml);
    return parts.map((part, idx) =>
      idx === 0 ? `${prefix}${part}${suffix}` : `<code>${part}</code>`
    );
  }

  const keyLines = chunkTextForTelegram(
    key,
    Math.max(16, maxLength - 10),
    escapeHtml
  ).map((part, idx) => (idx === 0 ? `• <b>${part}:</b>` : `<b>${part}</b>`));
  const valueLines = chunkTextForTelegram(
    value,
    Math.max(16, maxLength - 13),
    escapeHtml
  ).map((part) => `<code>${part}</code>`);
  return [...keyLines, ...valueLines];
};

const buildFooterChunks = (
  input: AlertFormatInput,
  maxLength: number
): string[] => {
  const lines: string[] = [];

  if (input.fields !== undefined) {
    for (const [k, v] of Object.entries(input.fields)) {
      lines.push(...buildFieldLines(k, v, maxLength));
    }
  }

  if (input.suppressedCount !== undefined && input.suppressedCount > 0) {
    lines.push(`<i>${formatSuppressedCountText(input.suppressedCount)}</i>`);
  }

  return groupHtmlLines(lines, "\n", maxLength);
};

const appendFooterChunks = (
  chunks: string[],
  footerChunks: readonly string[],
  maxLength: number
): void => {
  for (const footerChunk of footerChunks) {
    const lastIndex = chunks.length - 1;
    const lastChunk = chunks[lastIndex];
    if (
      lastChunk !== undefined &&
      lastChunk.length + 2 + footerChunk.length <= maxLength
    ) {
      chunks[lastIndex] = `${lastChunk}\n\n${footerChunk}`;
    } else {
      chunks.push(footerChunk);
    }
  }
};

/**
 * Formats an alert/notification into one or more Telegram HTML-safe chunks
 * (each strictly <= maxLength characters, never slicing mid-HTML-tag).
 */
export const formatAlertHtmlChunks = (
  input: AlertFormatInput,
  maxLength: number = TELEGRAM_MAX_MESSAGE_LENGTH
): string[] => {
  const headerChunks = buildHeaderChunks(input, maxLength);
  const footerChunks = buildFooterChunks(input, maxLength);
  const bodyRaw = input.text.replaceAll("\r\n", "\n");
  const escapedBody = escapeHtml(bodyRaw);

  if (headerChunks.length <= 1 && footerChunks.length <= 1) {
    const combined = [headerChunks[0] ?? "", escapedBody, footerChunks[0] ?? ""]
      .filter((part) => part.length > 0)
      .join("\n\n");

    if (combined.length <= maxLength) {
      return [combined];
    }
  }

  const chunks: string[] = [];

  // Emit header: if single header fits with >= 128 chars left for body, share chunk 1
  const singleHeader = headerChunks.length === 1 ? headerChunks[0] : undefined;
  const headerOverhead =
    singleHeader !== undefined && singleHeader.length > 0
      ? singleHeader.length + 2
      : 0;
  const inlineBudget = maxLength - headerOverhead;

  if (
    singleHeader !== undefined &&
    inlineBudget >= MIN_INLINE_BODY_BUDGET &&
    bodyRaw.length > 0
  ) {
    const firstRawSplit = findBestRawSplitIndex(
      bodyRaw,
      inlineBudget,
      escapeHtml
    );
    const firstBodyHtml = escapeHtml(bodyRaw.slice(0, firstRawSplit).trimEnd());
    const restBodyRaw = bodyRaw
      .slice(firstRawSplit)
      .replace(LEADING_NEWLINES_REGEX, "");

    chunks.push(
      [singleHeader, firstBodyHtml].filter((p) => p.length > 0).join("\n\n")
    );
    if (restBodyRaw.length > 0) {
      chunks.push(...chunkTextForTelegram(restBodyRaw, maxLength, escapeHtml));
    }
  } else {
    chunks.push(...headerChunks);
    if (bodyRaw.length > 0) {
      chunks.push(...chunkTextForTelegram(bodyRaw, maxLength, escapeHtml));
    }
  }

  appendFooterChunks(chunks, footerChunks, maxLength);

  return chunks.length > 0 ? chunks : [""];
};

/**
 * Formats an alert/notification as plain text (used when oversizeMode="document").
 */
export const formatAlertPlainText = (input: AlertFormatInput): string => {
  const headerLines: string[] = [];
  const trimmedTitle = input.title?.trim() ?? "";
  const trimmedSource = input.source?.trim() ?? "";

  if (input.level !== undefined) {
    const label = SEVERITY_LABEL[input.level];
    headerLines.push(
      trimmedTitle.length > 0 ? `[${label}] ${trimmedTitle}` : `[${label}]`
    );
  } else if (trimmedTitle.length > 0) {
    headerLines.push(trimmedTitle);
  }

  if (trimmedSource.length > 0) {
    headerLines.push(`المصدر: ${trimmedSource}`);
  }

  const footerLines: string[] = [];
  if (input.fields !== undefined) {
    for (const [k, v] of Object.entries(input.fields)) {
      footerLines.push(`- ${k}: ${v}`);
    }
  }
  if (input.suppressedCount !== undefined && input.suppressedCount > 0) {
    footerLines.push(formatSuppressedCountText(input.suppressedCount));
  }

  return [
    headerLines.join("\n"),
    input.text.replaceAll("\r\n", "\n"),
    footerLines.join("\n"),
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
};

export interface SplitCaptionResult {
  readonly captionHtml: string;
  readonly overflowRawText: string | undefined;
}

/**
 * Splits a raw caption so the escaped HTML caption fits Telegram's 1024-char limit,
 * returning any remaining raw text to be sent as a follow-up message.
 */
export const splitCaptionForTelegram = (
  rawCaption: string,
  maxCaptionLength: number = TELEGRAM_MAX_CAPTION_LENGTH
): SplitCaptionResult => {
  const normalized = rawCaption.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    return { captionHtml: "", overflowRawText: undefined };
  }

  const escapedFull = escapeHtml(normalized);
  if (escapedFull.length <= maxCaptionLength) {
    return { captionHtml: escapedFull, overflowRawText: undefined };
  }

  const suffix = "…";
  const splitAt = findBestRawSplitIndex(
    normalized,
    maxCaptionLength - suffix.length,
    escapeHtml
  );
  const head = normalized.slice(0, splitAt).trimEnd();
  const tail = normalized.slice(splitAt).trimStart();

  return {
    captionHtml: `${escapeHtml(head)}${suffix}`,
    overflowRawText: tail.length > 0 ? tail : undefined,
  };
};
