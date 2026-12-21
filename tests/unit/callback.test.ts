import { describe, expect, it } from "vitest";

import { PulsegramError } from "../../src/core/errors.js";
import {
  buildInlineKeyboard,
  decodeCallbackData,
  encodeCallbackData,
  TELEGRAM_MAX_CALLBACK_BYTES,
} from "../../src/telegram/callback.js";

describe("callback_data codec", () => {
  it("encodes and decodes compact callback payloads <= 64 bytes", () => {
    const encoded = encodeCallbackData("abc123XY", 2);
    expect(encoded).toBe("pg:abc123XY:2");
    expect(Buffer.byteLength(encoded, "utf-8")).toBeLessThanOrEqual(
      TELEGRAM_MAX_CALLBACK_BYTES
    );
    expect(decodeCallbackData(encoded)).toEqual({
      shortId: "abc123XY",
      index: 2,
    });
  });

  it("rejects invalid shortIds or negative button indexes", () => {
    expect(() => encodeCallbackData("bad:colon", 0)).toThrow(PulsegramError);
    expect(() => encodeCallbackData("validId1", -1)).toThrow(PulsegramError);
  });

  it("returns null for unrecognized callback payloads", () => {
    expect(decodeCallbackData("other:abc:0")).toBeNull();
    expect(decodeCallbackData("pg:abc:notnum")).toBeNull();
    expect(decodeCallbackData("pg:onlytwo")).toBeNull();
  });

  it("builds inline keyboards in rows with valid callback_data", () => {
    const markup = buildInlineKeyboard(
      "p9x8A1",
      [
        { label: "Approve", value: "approve" },
        { label: "Reject", value: "reject" },
        { label: "Defer", value: "defer" },
      ],
      2
    );

    expect(markup.inline_keyboard).toHaveLength(2);
    expect(markup.inline_keyboard[0]).toEqual([
      { text: "Approve", callback_data: "pg:p9x8A1:0" },
      { text: "Reject", callback_data: "pg:p9x8A1:1" },
    ]);
    expect(markup.inline_keyboard[1]).toEqual([
      { text: "Defer", callback_data: "pg:p9x8A1:2" },
    ]);
  });
});
