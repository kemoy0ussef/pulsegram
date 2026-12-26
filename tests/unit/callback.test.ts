import { describe, expect, it } from "vitest";

import { PulsegramError } from "../../src/core/errors.js";
import { buildMainReplyKeyboard } from "../../src/hub/commands.js";
import {
  buildInlineKeyboard,
  decodeCallbackData,
  decodeCommandCallback,
  encodeCallbackData,
  encodeCommandCallback,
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

  it("builds main reply keyboard without is_persistent: true while preserving resize_keyboard and buttons", () => {
    const regular = buildMainReplyKeyboard(false);
    expect(regular.is_persistent).not.toBe(true);
    expect(regular.resize_keyboard).toBe(true);
    expect(regular.input_field_placeholder).toBe(
      "Choose a command or reply..."
    );
    expect(regular.keyboard).toEqual([
      [{ text: "📊 Status" }, { text: "📋 Pending" }],
      [{ text: "🔕 Mute" }, { text: "🔔 Unmute" }],
      [{ text: "🕘 History" }, { text: "🚪 Leave" }],
    ]);

    const admin = buildMainReplyKeyboard(true);
    expect(admin.is_persistent).not.toBe(true);
    expect(admin.resize_keyboard).toBe(true);
    expect(admin.input_field_placeholder).toBe("Choose a command or reply...");
    expect(admin.keyboard).toEqual([
      [{ text: "📊 Status" }, { text: "📋 Pending" }],
      [{ text: "🔕 Mute" }, { text: "🔔 Unmute" }],
      [{ text: "🕘 History" }, { text: "🚪 Leave" }],
      [{ text: "👥 Subscribers" }, { text: "🔑 Password" }],
    ]);
  });
});
