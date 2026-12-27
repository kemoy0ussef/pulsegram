import { describe, expect, it } from "vitest";

import {
  buildCustomInlineKeyboard,
  inlineButton,
} from "../../src/bot/buttons.js";
import { PulsegramError } from "../../src/core/errors.js";
import { buildMainReplyKeyboard } from "../../src/hub/commands.js";
import {
  buildInlineKeyboard,
  decodeCallbackData,
  decodeCommandCallback,
  decodeExtensionCallback,
  encodeCallbackData,
  encodeCommandCallback,
  encodeExtensionCallback,
  EXTENSION_CALLBACK_PREFIX,
  TELEGRAM_MAX_CALLBACK_BYTES,
} from "../../src/telegram/callback.js";
import type { CommandCallbackAction } from "../../src/telegram/callback.js";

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

  it("encodes and decodes pgcmd command callbacks without colliding with pg prompt callbacks", () => {
    const actions: CommandCallbackAction[] = [
      { kind: "status" },
      { kind: "pending" },
      { kind: "cancel", shortId: "p9x8A1" },
      { kind: "cancel_all" },
      { kind: "mute", duration: "30m" },
      { kind: "unmute" },
      { kind: "history", count: 10 },
      { kind: "leave_yes" },
      { kind: "leave_cancel" },
      { kind: "subs" },
      { kind: "rmsub", userId: 42_001 },
      { kind: "rmsub_yes", userId: 42_001 },
      { kind: "pwd_cancel" },
    ];

    for (const action of actions) {
      const encoded = encodeCommandCallback(action);
      expect(encoded.startsWith("pgcmd:")).toBe(true);
      expect(Buffer.byteLength(encoded, "utf-8")).toBeLessThanOrEqual(
        TELEGRAM_MAX_CALLBACK_BYTES
      );
      expect(decodeCommandCallback(encoded)).toEqual(action);
      expect(decodeCallbackData(encoded)).toBeNull();
    }

    expect(decodeCommandCallback("pg:abc123XY:0")).toBeNull();
    expect(decodeCommandCallback("pgcmd:unknown")).toBeNull();
    expect(decodeCommandCallback("pgcmd:history:99")).toBeNull();
    expect(decodeCommandCallback("pgcmd:mute:forever")).toBeNull();
    expect(decodeCommandCallback("pgcmd:rmsub:0")).toBeNull();
    expect(decodeCommandCallback("pgcmd:rmsub_yes:notnum")).toBeNull();
    expect(() =>
      encodeCommandCallback({ kind: "cancel", shortId: "bad:id" })
    ).toThrow(PulsegramError);
    expect(() =>
      encodeCommandCallback({ kind: "mute", duration: "bad" })
    ).toThrow(PulsegramError);
    expect(() => encodeCommandCallback({ kind: "rmsub", userId: 0 })).toThrow(
      PulsegramError
    );
  });

  it("builds persistent main reply keyboard while preserving resize_keyboard and buttons", () => {
    const regular = buildMainReplyKeyboard(false);
    expect(regular.is_persistent).toBe(true);
    expect(regular.resize_keyboard).toBe(true);
    expect(regular.input_field_placeholder).toBe(
      "اختار أمر من تحت أو ابعت ردك..."
    );
    expect(regular.keyboard).toEqual([
      [{ text: "🔕 كتم" }, { text: "🔔 إلغاء الكتم" }],
      [{ text: "🚪 خروج" }],
    ]);

    const admin = buildMainReplyKeyboard(true);
    expect(admin.is_persistent).toBe(true);
    expect(admin.resize_keyboard).toBe(true);
    expect(admin.input_field_placeholder).toBe(
      "اختار أمر من تحت أو ابعت ردك..."
    );
    expect(admin.keyboard).toEqual([
      [{ text: "🔕 كتم" }, { text: "🔔 إلغاء الكتم" }],
      [{ text: "📊 الحالة" }, { text: "👥 المشتركين" }],
      [{ text: "🔑 الباسورد" }, { text: "🚪 خروج" }],
    ]);
  });

  it("encodes and decodes pgext extension callbacks without colliding with pg or pgcmd", () => {
    expect(EXTENSION_CALLBACK_PREFIX).toBe("pgext");

    const noPayload = encodeExtensionCallback("refresh_list");
    expect(noPayload).toBe("pgext:refresh_list");
    expect(decodeExtensionCallback(noPayload)).toEqual({
      actionId: "refresh_list",
    });

    const emptyPayload = encodeExtensionCallback("refresh_list", "");
    expect(emptyPayload).toBe("pgext:refresh_list");
    expect(decodeExtensionCallback("pgext:refresh_list:")).toEqual({
      actionId: "refresh_list",
    });

    const colonPayload = encodeExtensionCallback("pick", "item:42:extra");
    expect(colonPayload).toBe("pgext:pick:item:42:extra");
    expect(decodeExtensionCallback(colonPayload)).toEqual({
      actionId: "pick",
      payload: "item:42:extra",
    });

    // Zero collision across namespaces
    expect(decodeCallbackData(colonPayload)).toBeNull();
    expect(decodeCommandCallback(colonPayload)).toBeNull();
    expect(decodeExtensionCallback("pg:abc123XY:0")).toBeNull();
    expect(decodeExtensionCallback("pgcmd:status")).toBeNull();
    expect(decodeExtensionCallback("pgext:")).toBeNull();
    expect(decodeExtensionCallback("pgext:bad action:1")).toBeNull();

    // Multi-byte UTF-8 boundary: "pgext:a:" is 8 bytes; 56 bytes left
    // 28 Arabic chars * 2 bytes = 56 bytes -> total 64 bytes
    const arabicExact64 = "م".repeat(28);
    const encodedExact = encodeExtensionCallback("a", arabicExact64);
    expect(Buffer.byteLength(encodedExact, "utf-8")).toBe(64);
    expect(decodeExtensionCallback(encodedExact)).toEqual({
      actionId: "a",
      payload: arabicExact64,
    });

    // 14 four-byte emoji = 56 bytes -> total 64 bytes
    const emojiExact64 = "🔥".repeat(14);
    const encodedEmoji = encodeExtensionCallback("a", emojiExact64);
    expect(Buffer.byteLength(encodedEmoji, "utf-8")).toBe(64);
    expect(decodeExtensionCallback(encodedEmoji)).toEqual({
      actionId: "a",
      payload: emojiExact64,
    });

    // 65 bytes must throw with byte count
    const over64 = `${arabicExact64}x`;
    expect(() => encodeExtensionCallback("a", over64)).toThrow(PulsegramError);
    expect(() => encodeExtensionCallback("a", over64)).toThrow(/65 bytes/u);

    // Invalid actionIds
    expect(() => encodeExtensionCallback("")).toThrow(PulsegramError);
    expect(() => encodeExtensionCallback("has:colon")).toThrow(PulsegramError);
    expect(() => encodeExtensionCallback("has space")).toThrow(PulsegramError);
    expect(() => encodeExtensionCallback("a".repeat(33))).toThrow(
      PulsegramError
    );
  });

  it("builds and validates custom inline buttons and keyboards", () => {
    const actionBtn = inlineButton.action("Pick Item", "pick", "item:42");
    const urlBtn = inlineButton.url("Docs", "https://example.com/docs");

    const keyboard = buildCustomInlineKeyboard([[actionBtn, urlBtn]]);
    expect(keyboard).toEqual({
      inline_keyboard: [
        [
          { text: "Pick Item", callback_data: "pgext:pick:item:42" },
          { text: "Docs", url: "https://example.com/docs" },
        ],
      ],
    });

    // Eager validation on inlineButton helpers
    expect(() => inlineButton.action("", "pick")).toThrow(PulsegramError);
    expect(() => inlineButton.action("   ", "pick")).toThrow(PulsegramError);
    expect(() => inlineButton.action("x".repeat(65), "pick")).toThrow(
      PulsegramError
    );
    expect(() => inlineButton.action("Bad", "bad:id")).toThrow(PulsegramError);
    expect(() => inlineButton.action("TooBig", "a", "x".repeat(60))).toThrow(
      PulsegramError
    );

    expect(() => inlineButton.url("", "https://example.com")).toThrow(
      PulsegramError
    );
    expect(() => inlineButton.url("Bad", "not-a-url")).toThrow(PulsegramError);
    const badProtoUrl = ["javascript", "alert(1)"].join(":");
    expect(() => inlineButton.url("BadProto", badProtoUrl)).toThrow(
      PulsegramError
    );
    expect(() => inlineButton.url("Ftp", "ftp://example.com/file")).toThrow(
      PulsegramError
    );

    // Keyboard row & total button limits
    expect(() => buildCustomInlineKeyboard([])).toThrow(PulsegramError);
    expect(() => buildCustomInlineKeyboard([[]])).toThrow(PulsegramError);

    const nineButtons = Array.from({ length: 9 }, (_item, i) =>
      inlineButton.action(`B${String(i)}`, "act", String(i))
    );
    expect(() => buildCustomInlineKeyboard([nineButtons])).toThrow(
      PulsegramError
    );

    const rowsOver100 = Array.from({ length: 13 }, (_row, r) =>
      Array.from({ length: 8 }, (_col, c) =>
        inlineButton.action(`B${String(r)}_${String(c)}`, "act", String(r))
      )
    );
    expect(() => buildCustomInlineKeyboard(rowsOver100)).toThrow(
      PulsegramError
    );
  });
});
