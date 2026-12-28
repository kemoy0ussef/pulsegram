import { describe, expect, it } from "vitest";

import {
  chunkTextForTelegram,
  escapeHtml,
  formatAlertHtmlChunks,
  formatAlertPlainText,
  sliceSafeUtf16,
  splitCaptionForTelegram,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "../../src/core/format.js";

const hasLoneSurrogate = (str: string): boolean => {
  for (let i = 0; i < str.length; i += 1) {
    // oxlint-disable-next-line unicorn/prefer-code-point -- must inspect raw UTF-16 code units to detect lone surrogates
    const code = str.charCodeAt(i);
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      // oxlint-disable-next-line unicorn/prefer-code-point -- must inspect raw UTF-16 code units to detect lone surrogates
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc_00 && next <= 0xdf_ff)) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc_00 && code <= 0xdf_ff) {
      return true;
    }
  }
  return false;
};

describe("format utilities", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml('<script>alert("x") & 1 > 0</script>')).toBe(
      '&lt;script&gt;alert("x") &amp; 1 &gt; 0&lt;/script&gt;'
    );
  });

  it("chunks >4096 char text cleanly without breaking HTML entities or tags", () => {
    const paragraph = `${"<tag> & value ".repeat(40)}\n\n`;
    const hugeText = paragraph.repeat(20);
    const chunks = chunkTextForTelegram(hugeText);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      expect(chunk).not.toMatch(/&(?!amp;|lt;|gt;)/u);
    }
  });

  it("formats severity alerts with title, source, fields, and suppressed count", () => {
    const chunks = formatAlertHtmlChunks({
      level: "critical",
      title: "Database Down",
      source: "pg-monitor",
      text: "Primary node <db-1> failed health check",
      fields: { host: "db-1.internal", retries: "3" },
      suppressedCount: 4,
    });

    expect(chunks).toHaveLength(1);
    const [html] = chunks;
    expect(html).toContain("🚨 <b>عاجل — Database Down</b>");
    expect(html).toContain("<i>المصدر: pg-monitor</i>");
    expect(html).toContain("Primary node &lt;db-1&gt; failed health check");
    expect(html).toContain("• <b>host:</b> <code>db-1.internal</code>");
    expect(html).toContain("(+4 إشعارات مكررة تم تجاهلها مؤقتاً)");
  });

  it("formats singular suppressed count and plain text alerts in Egyptian Arabic", () => {
    const htmlChunks = formatAlertHtmlChunks({
      level: "success",
      title: "Deploy Done",
      source: "ci-runner",
      text: "All checks passed",
      suppressedCount: 1,
    });
    expect(htmlChunks).toHaveLength(1);
    expect(htmlChunks[0]).toContain("✅ <b>تمام — Deploy Done</b>");
    expect(htmlChunks[0]).toContain("<i>المصدر: ci-runner</i>");
    expect(htmlChunks[0]).toContain("(+1 إشعار مكرر تم تجاهله مؤقتاً)");

    const plain = formatAlertPlainText({
      level: "error",
      title: "Build Failed",
      source: "ci-runner",
      text: "Exit code 1",
      suppressedCount: 1,
    });
    expect(plain).toContain("[خطأ] Build Failed");
    expect(plain).toContain("المصدر: ci-runner");
    expect(plain).toContain("(+1 إشعار مكرر تم تجاهله مؤقتاً)");
  });

  it("splits oversized alert bodies across multiple valid HTML chunks", () => {
    const body = Array.from(
      { length: 120 },
      (_, idx) => `Line ${String(idx)}: <value & detail> ${"x".repeat(45)}`
    ).join("\n");

    const chunks = formatAlertHtmlChunks({
      level: "warn",
      title: "Long Report",
      source: "nightly-job",
      text: body,
      fields: { status: "partial" },
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toContain("⚠️ <b>تحذير — Long Report</b>");
    expect(chunks.at(-1)).toContain("• <b>status:</b> <code>partial</code>");
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
    }
  });

  it("enforces 1024-char caption limit and returns overflow text", () => {
    const longCaption = `Caption with <angle> & text ${"a".repeat(1200)}`;
    const result = splitCaptionForTelegram(longCaption);

    expect(result.captionHtml.length).toBeLessThanOrEqual(
      TELEGRAM_MAX_CAPTION_LENGTH
    );
    expect(result.captionHtml.endsWith("…")).toBe(true);
    expect(result.overflowRawText).toBeDefined();
    expect((result.overflowRawText ?? "").length).toBeGreaterThan(100);
  });

  it("handles oversized title without slicing mid-HTML-tag", () => {
    const hugeTitle = `Alert <title> & ${"T".repeat(4200)}`;
    const chunks = formatAlertHtmlChunks({
      level: "error",
      title: hugeTitle,
      text: "Body text <ok>",
    });

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      const openBold = (chunk.match(/<b>/gu) ?? []).length;
      const closeBold = (chunk.match(/<\/b>/gu) ?? []).length;
      expect(openBold).toBe(closeBold);
    }
    expect(chunks.at(-1)).toContain("Body text &lt;ok&gt;");
  });

  it("handles oversized footer fields without slicing mid-HTML-tag", () => {
    const fields: Record<string, string> = {};
    for (let i = 0; i < 12; i += 1) {
      fields[`key_${String(i)}`] = `<val & ${"V".repeat(500)}>`;
    }
    fields.massive = `start <mid> & ${"M".repeat(4500)}`;

    const chunks = formatAlertHtmlChunks({
      level: "info",
      title: "Huge Fields",
      text: "Short body",
      fields,
    });

    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_MESSAGE_LENGTH);
      const openCode = (chunk.match(/<code>/gu) ?? []).length;
      const closeCode = (chunk.match(/<\/code>/gu) ?? []).length;
      expect(openCode).toBe(closeCode);
      const openBold = (chunk.match(/<b>/gu) ?? []).length;
      const closeBold = (chunk.match(/<\/b>/gu) ?? []).length;
      expect(openBold).toBe(closeBold);
    }
  });

  it("never produces lone UTF-16 surrogates when splitting or slicing emoji strings", () => {
    // Place emoji right across exact boundary (length 1 + 2 = 3, maxUnits = 2)
    expect(sliceSafeUtf16("a😀b", 2)).toBe("a");
    expect(sliceSafeUtf16("a😀b", 3)).toBe("a😀");
    expect(hasLoneSurrogate(sliceSafeUtf16("a😀b", 2))).toBe(false);

    // Odd maxLength with continuous emojis forces split between surrogate pairs
    const emojis = "😀".repeat(2500);
    const chunks = chunkTextForTelegram(emojis, 101, (s) => s);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(101);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
    expect(chunks.join("")).toBe(emojis);

    const prefixed = `x${"🚀".repeat(500)}`;
    const caption = splitCaptionForTelegram(prefixed, 101);
    expect(hasLoneSurrogate(caption.captionHtml)).toBe(false);
    expect(hasLoneSurrogate(caption.overflowRawText ?? "")).toBe(false);
  });
});
