import { afterEach, describe, expect, it } from "vitest";

import { openPulsegramDatabase } from "../../src/db/database.js";
import type { PulsegramDatabase } from "../../src/db/database.js";
import { LATEST_SCHEMA_VERSION } from "../../src/db/migrations.js";
import { createRepositories } from "../../src/db/repositories.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const dbs: PulsegramDatabase[] = [];
const workspaces: TempWorkspace[] = [];

const openTestDb = () => {
  const ws = createTempWorkspace("pulsegram-db-");
  workspaces.push(ws);
  const database = openPulsegramDatabase(ws.dir);
  dbs.push(database);
  return { ws, database, repos: createRepositories(database) };
};

afterEach(() => {
  while (dbs.length > 0) {
    dbs.pop()?.close();
  }
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

describe("SQLite repositories", () => {
  it("runs v1 migrations, enables WAL mode, and persists state & receivers across reopen", () => {
    const { ws, database, repos } = openTestDb();
    expect(database.schemaVersion).toBe(LATEST_SCHEMA_VERSION);

    const journalRow = database.db.prepare("PRAGMA journal_mode").get();
    expect(journalRow).toEqual({ journal_mode: "wal" });

    repos.setLastUpdateId(9001);
    repos.upsertReceiver({
      userId: 101,
      username: "Alice",
      firstName: "Alice",
      lastName: "Smith",
    });
    repos.setReceiverMutedUntil(101, 1_900_000_000_000);
    database.close();

    const reopened = openPulsegramDatabase(ws.dir);
    dbs.push(reopened);
    const reopenedRepos = createRepositories(reopened);
    expect(reopened.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    expect(reopenedRepos.getLastUpdateId()).toBe(9001);
    expect(reopenedRepos.getReceiverMutedUntil(101)).toBe(1_900_000_000_000);
    expect(reopenedRepos.resolveReceiver("@alice")?.userId).toBe(101);
    expect(reopenedRepos.resolveReceiver("101")?.firstName).toBe("Alice");
    expect(reopenedRepos.resolveReceiver("@unknown")).toBeNull();
  });

  it("tracks registration_attempts and enforces brute-force lockout without adding to receivers", () => {
    const { repos } = openTestDb();
    const base = 1_700_000_000_000;

    repos.setAwaitingPassword(555, true, base);
    expect(repos.getRegistrationAttempt(555)?.awaitingPassword).toBe(true);
    expect(repos.isReceiverRegistered(555)).toBe(false);

    for (let i = 1; i <= 4; i += 1) {
      const res = repos.recordFailedPasswordAttempt(555, {
        maxFailures: 5,
        lockoutMs: 60_000,
        nowMs: base + i * 1000,
      });
      expect(res.failedCount).toBe(i);
      expect(res.lockedUntilMs).toBeNull();
    }

    const locked = repos.recordFailedPasswordAttempt(555, {
      maxFailures: 5,
      lockoutMs: 60_000,
      nowMs: base + 5000,
    });
    expect(locked.lockedUntilMs).toBe(base + 65_000);
    expect(repos.getRegistrationAttempt(555)?.awaitingPassword).toBe(false);
    expect(repos.isReceiverRegistered(555)).toBe(false);

    repos.clearRegistrationAttempt(555);
    expect(repos.getRegistrationAttempt(555)).toBeNull();
  });

  it("tracks dedupe cooldowns per chatId independently", () => {
    const { repos } = openTestDb();
    const base = 1_700_000_000_000;

    const firstA = repos.checkAndRecordDedupe(101, "disk-full", 60_000, base);
    expect(firstA.suppressed).toBe(false);

    // Same key on chat B is NOT suppressed by chat A
    const firstB = repos.checkAndRecordDedupe(
      202,
      "disk-full",
      60_000,
      base + 1000
    );
    expect(firstB.suppressed).toBe(false);

    const dupA1 = repos.checkAndRecordDedupe(
      101,
      "disk-full",
      60_000,
      base + 5000
    );
    expect(dupA1.suppressed).toBe(true);
    expect(dupA1.suppressedCount).toBe(1);

    const dupA2 = repos.checkAndRecordDedupe(
      101,
      "disk-full",
      60_000,
      base + 10_000
    );
    expect(dupA2.suppressed).toBe(true);
    expect(dupA2.suppressedCount).toBe(2);

    const afterCooldown = repos.checkAndRecordDedupe(
      101,
      "disk-full",
      60_000,
      base + 65_000
    );
    expect(afterCooldown).toEqual({
      suppressed: false,
      suppressedCount: 0,
      previousSuppressedCount: 2,
    });
  });

  it("prevents double-answering races, scopes cancels per chat, and cancels prompts on removeReceiver", () => {
    const { repos } = openTestDb();
    const now = 1_700_000_000_000;
    repos.upsertReceiver({ userId: 42, username: "alice" });
    repos.upsertReceiver({ userId: 99, username: "bob" });

    const p1 = repos.createPrompt({
      chatId: 42,
      text: "Deploy to prod?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ],
      expiresAt: now + 10_000,
      createdAt: now,
    });

    // Bob cannot cancel Alice's prompt
    expect(
      repos.cancelPromptIfPending(p1.id, { chatId: 99, nowMs: now })
    ).toBeNull();

    const firstAnswer = repos.answerPromptIfPending(p1.id, {
      answerText: "Yes",
      answerValue: "yes",
      answerSource: "button",
      answerMessageId: 101,
      answeredAt: now + 1000,
    });
    expect(firstAnswer?.status).toBe("answered");

    const secondAnswer = repos.answerPromptIfPending(p1.id, {
      answerText: "No",
      answerValue: "no",
      answerSource: "button",
      answerMessageId: 102,
      answeredAt: now + 2000,
    });
    expect(secondAnswer).toBeNull();

    const pAlice = repos.createPrompt({
      chatId: 42,
      text: "Alice pending",
      expiresAt: now + 5000,
      createdAt: now,
    });
    const pBob = repos.createPrompt({
      chatId: 99,
      text: "Bob pending",
      expiresAt: now + 50_000,
      createdAt: now,
    });

    const removedAlice = repos.removeReceiver(42, now + 1000);
    expect(removedAlice.removed).toBe(true);
    expect(removedAlice.cancelledPrompts.map((p) => p.id)).toEqual([pAlice.id]);
    expect(repos.isReceiverRegistered(42)).toBe(false);
    expect(repos.getPromptById(pBob.id)?.status).toBe("pending");

    const expired = repos.expireDuePrompts(now + 60_000);
    expect(expired.map((p) => p.id)).toEqual([pBob.id]);
  });

  it("isolates overlapping telegramMessageId lookups and replies per chatId", () => {
    const { repos } = openTestDb();
    const t0 = 1_700_000_000_000;

    // Both chats have telegramMessageId = 500
    repos.insertMessage({
      direction: "outbound",
      telegramMessageId: 500,
      chatId: 42,
      text: "Alice job finished",
      createdAt: t0,
    });
    repos.insertMessage({
      direction: "outbound",
      telegramMessageId: 500,
      chatId: 99,
      text: "Bob job finished",
      createdAt: t0,
    });

    repos.insertMessage({
      direction: "inbound",
      telegramMessageId: 501,
      chatId: 42,
      text: "alice says ok",
      createdAt: t0 + 1000,
    });

    // Scoped lookup returns Alice's reply for chat 42 and nothing for chat 99
    const aliceReplies = repos.findRepliesForMessage(500, {
      chatId: 42,
      allowUnreplied: true,
    });
    expect(aliceReplies).toHaveLength(1);
    expect(aliceReplies[0]?.text).toBe("alice says ok");

    const bobReplies = repos.findRepliesForMessage(500, {
      chatId: 99,
      allowUnreplied: true,
    });
    expect(bobReplies).toHaveLength(0);

    // Explicit swipe-reply on chat 42 still isolates cleanly from chat 99
    repos.insertMessage({
      direction: "inbound",
      telegramMessageId: 503,
      chatId: 99,
      replyToMessageId: 500,
      text: "bob explicit reply",
      createdAt: t0 + 3000,
    });
    expect(
      repos.findRepliesForMessage(500, { chatId: 42, allowUnreplied: false })
    ).toHaveLength(0);
    expect(
      repos.findRepliesForMessage(500, { chatId: 99, allowUnreplied: false })[0]
        ?.text
    ).toBe("bob explicit reply");
  });
});
