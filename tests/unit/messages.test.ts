import { describe, expect, it } from "vitest";

import {
  buildMainReplyKeyboard,
  resolveCommandFromText,
} from "../../src/hub/commands.js";
import {
  formatArabicDuration,
  INPUT_FIELD_PLACEHOLDER,
  LEGACY_MENU_BUTTON_LABELS,
  MENU_BUTTON_LABELS,
} from "../../src/hub/messages.js";

describe("formatArabicDuration", () => {
  it("handles edge cases (0, negative, non-finite, sub-second)", () => {
    expect(formatArabicDuration(0)).toBe("0 ثانية");
    expect(formatArabicDuration(-5000)).toBe("0 ثانية");
    expect(formatArabicDuration(Number.NaN)).toBe("0 ثانية");
    expect(formatArabicDuration(Number.POSITIVE_INFINITY)).toBe("0 ثانية");
    expect(formatArabicDuration(1)).toBe("أقل من ثانية");
    expect(formatArabicDuration(500)).toBe("أقل من ثانية");
    expect(formatArabicDuration(999)).toBe("أقل من ثانية");
  });

  it("formats seconds naturally in Egyptian Arabic", () => {
    expect(formatArabicDuration(1000)).toBe("ثانية");
    expect(formatArabicDuration(2000)).toBe("ثانيتين");
    expect(formatArabicDuration(5000)).toBe("5 ثواني");
    expect(formatArabicDuration(10_000)).toBe("10 ثواني");
    expect(formatArabicDuration(30_000)).toBe("30 ثانية");
  });

  it("formats minutes naturally in Egyptian Arabic", () => {
    expect(formatArabicDuration(60_000)).toBe("دقيقة");
    expect(formatArabicDuration(2 * 60_000)).toBe("دقيقتين");
    expect(formatArabicDuration(5 * 60_000)).toBe("5 دقايق");
    expect(formatArabicDuration(15 * 60_000)).toBe("15 دقيقة");
    expect(formatArabicDuration(30 * 60_000)).toBe("30 دقيقة");
  });

  it("formats hours naturally in Egyptian Arabic", () => {
    expect(formatArabicDuration(3_600_000)).toBe("ساعة");
    expect(formatArabicDuration(2 * 3_600_000)).toBe("ساعتين");
    expect(formatArabicDuration(3 * 3_600_000)).toBe("3 ساعات");
    expect(formatArabicDuration(8 * 3_600_000)).toBe("8 ساعات");
    expect(formatArabicDuration(12 * 3_600_000)).toBe("12 ساعة");
  });

  it("formats days and compound durations naturally in Egyptian Arabic", () => {
    expect(formatArabicDuration(86_400_000)).toBe("يوم");
    expect(formatArabicDuration(2 * 86_400_000)).toBe("يومين");
    expect(formatArabicDuration(5 * 86_400_000)).toBe("5 أيام");
    expect(formatArabicDuration(12 * 86_400_000)).toBe("12 يوم");
    expect(formatArabicDuration(90_000)).toBe("دقيقة و 30 ثانية");
    expect(formatArabicDuration(3_600_000 + 30 * 60_000)).toBe(
      "ساعة و 30 دقيقة"
    );
  });
});

describe("reply keyboard and button mappings", () => {
  it("exports only the 6 active menu buttons and keeps placeholder under 64 chars", () => {
    expect(Object.keys(MENU_BUTTON_LABELS).toSorted()).toEqual([
      "leave",
      "mute",
      "password",
      "status",
      "subscribers",
      "unmute",
    ]);
    expect(INPUT_FIELD_PLACEHOLDER.length).toBeLessThan(64);
  });

  it("builds non-admin keyboard with only Mute, Unmute, and Leave", () => {
    const markup = buildMainReplyKeyboard(false);
    expect(markup.keyboard).toEqual([
      [{ text: MENU_BUTTON_LABELS.mute }, { text: MENU_BUTTON_LABELS.unmute }],
      [{ text: MENU_BUTTON_LABELS.leave }],
    ]);
  });

  it("builds admin keyboard with Mute, Unmute, Status, Subscribers, Password, and Leave (no Pending or History)", () => {
    const markup = buildMainReplyKeyboard(true);
    expect(markup.keyboard).toEqual([
      [{ text: MENU_BUTTON_LABELS.mute }, { text: MENU_BUTTON_LABELS.unmute }],
      [
        { text: MENU_BUTTON_LABELS.status },
        { text: MENU_BUTTON_LABELS.subscribers },
      ],
      [
        { text: MENU_BUTTON_LABELS.password },
        { text: MENU_BUTTON_LABELS.leave },
      ],
    ]);
  });

  it("maps both Arabic and legacy English labels for the 6 remaining buttons and drops Pending/History buttons", () => {
    expect(resolveCommandFromText(MENU_BUTTON_LABELS.status)).toEqual({
      cmd: "status",
      args: "",
      fromButton: true,
    });
    expect(resolveCommandFromText(LEGACY_MENU_BUTTON_LABELS.status)).toEqual({
      cmd: "status",
      args: "",
      fromButton: true,
    });
    expect(resolveCommandFromText(MENU_BUTTON_LABELS.leave)).toEqual({
      cmd: "leave_prompt",
      args: "",
      fromButton: true,
    });
    expect(resolveCommandFromText(LEGACY_MENU_BUTTON_LABELS.leave)).toEqual({
      cmd: "leave_prompt",
      args: "",
      fromButton: true,
    });
    expect(resolveCommandFromText("📋 Pending")).toBeNull();
    expect(resolveCommandFromText("🕘 History")).toBeNull();
  });
});
