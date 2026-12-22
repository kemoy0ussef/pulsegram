import { describe, expect, it } from "vitest";

import { formatReceiversHuman } from "../../src/cli/output.js";
import type { ReceiverRecord } from "../../src/core/types.js";

describe("formatReceiversHuman", () => {
  it("displays @username without duplicate @ and (no @username) when absent", () => {
    const registeredAt = Date.UTC(2026, 0, 1, 12, 0, 0);
    const receivers: ReceiverRecord[] = [
      {
        userId: 1001,
        username: "alice",
        firstName: "Alice",
        lastName: "Smith",
        registeredAt,
        mutedUntil: null,
      },
      {
        userId: 1002,
        username: "@@bob",
        firstName: "Bob",
        lastName: null,
        registeredAt,
        mutedUntil: null,
      },
      {
        userId: 1003,
        username: null,
        firstName: "Charlie",
        lastName: null,
        registeredAt,
        mutedUntil: null,
      },
      {
        userId: 1004,
        username: "   ",
        firstName: null,
        lastName: null,
        registeredAt,
        mutedUntil: null,
      },
    ];

    const lines = formatReceiversHuman(receivers).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("1001 @alice (Alice Smith)");
    expect(lines[1]).toContain("1002 @bob (Bob)");
    expect(lines[1]).not.toContain("@@bob");
    expect(lines[2]).toContain("1003 (no @username) (Charlie)");
    expect(lines[3]).toContain("1004 (no @username) — registered");
  });

  it("returns empty-state instructions when no receivers are registered", () => {
    expect(formatReceiversHuman([])).toContain("No registered receivers");
  });
});
