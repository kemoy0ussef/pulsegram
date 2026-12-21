import { describe, expect, it } from "vitest";

import { formatDuration, parseDuration } from "../../src/core/duration.js";
import { PulsegramError } from "../../src/core/errors.js";

describe("duration helpers", () => {
  it("parses simple and compound duration strings", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("2d")).toBe(172_800_000);
    expect(parseDuration("1500")).toBe(1500);
    expect(parseDuration(2500)).toBe(2500);
  });

  it("rejects invalid duration values", () => {
    expect(() => parseDuration("")).toThrow(PulsegramError);
    expect(() => parseDuration("-5s")).toThrow(PulsegramError);
    expect(() => parseDuration("5w")).toThrow(PulsegramError);
    expect(() => parseDuration(-100)).toThrow(PulsegramError);
    expect(() => parseDuration(Number.NaN)).toThrow(PulsegramError);
  });

  it("formats durations cleanly", () => {
    expect(formatDuration(250)).toBe("250ms");
    expect(formatDuration(30_000)).toBe("30s");
    expect(formatDuration(5_400_000)).toBe("1h30m");
    expect(formatDuration(90_061_000)).toBe("1d1h1m1s");
  });
});
