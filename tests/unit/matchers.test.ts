import { describe, expect, it } from "vitest";

import { matchesReply } from "../../src/core/matchers.js";

const confirmPredicate = (text: string, value?: string | null): boolean =>
  text.startsWith("go:") || value === "confirm";

describe("reply matchers", () => {
  it("matches everything when matcher is undefined", () => {
    expect(matchesReply("anything", undefined)).toBe(true);
  });

  it("matches exact strings case-insensitively by default", () => {
    expect(matchesReply("  YES ", "yes")).toBe(true);
    expect(matchesReply("no", "yes")).toBe(false);
    expect(matchesReply("YES", "yes", { caseSensitive: true })).toBe(false);
  });

  it("matches arrays of strings against either text or button value", () => {
    expect(
      matchesReply("Approve deploy", ["approve", "ok"], { value: "approve" })
    ).toBe(true);
    expect(matchesReply("cancel", ["approve", "ok"], { value: "cancel" })).toBe(
      false
    );
  });

  it("matches RegExp safely even with global flag", () => {
    const regex = /^deploy\s+v\d+$/giu;
    expect(matchesReply("deploy v2", regex)).toBe(true);
    expect(matchesReply("deploy v3", regex)).toBe(true);
    expect(matchesReply("rollback", regex)).toBe(false);
  });

  it("supports custom predicate functions", () => {
    expect(matchesReply("go:now", confirmPredicate)).toBe(true);
    expect(matchesReply("Tap", confirmPredicate, { value: "confirm" })).toBe(
      true
    );
    expect(matchesReply("stop", confirmPredicate, { value: "cancel" })).toBe(
      false
    );
  });
});
