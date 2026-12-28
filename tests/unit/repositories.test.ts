import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { PulsegramError } from "../../src/core/errors.js";
import {
  getDatabasePath,
  openPulsegramDatabase,
} from "../../src/db/database.js";
import type { PulsegramDatabase } from "../../src/db/database.js";
import { LATEST_SCHEMA_VERSION } from "../../src/db/migrations.js";
import {
  createRepositories,
  MAX_USER_STATE_KEY_LENGTH,
  MAX_USER_STATE_VALUE_BYTES,
} from "../../src/db/repositories.js";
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

  it("upgrades an existing v1 database to v2 cleanly without losing receivers or state", () => {
    const ws = createTempWorkspace("pulsegram-v1-upgrade-");
    workspaces.push(ws);
    const dbPath = getDatabasePath(ws.dir);

    const v1Db = new DatabaseSync(dbPath);
    v1Db.exec(`
      CREATE TABLE bot_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE receivers (
        user_id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        registered_at INTEGER NOT NULL,
        muted_until_ms INTEGER
      );
      CREATE TABLE registration_attempts (
        user_id INTEGER PRIMARY KEY,
        awaiting_password INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        locked_until_ms INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE prompts (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL UNIQUE,
        telegram_message_id INTEGER,
        chat_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL,
        source TEXT,
        options_json TEXT,
        allow_unreplied INTEGER NOT NULL DEFAULT 1,
        correlation_id TEXT,
        answer_text TEXT,
        answer_value TEXT,
        answer_source TEXT,
        answer_message_id INTEGER,
        answered_at INTEGER,
        expires_at INTEGER,
        edit_on_close INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL,
        telegram_message_id INTEGER,
        chat_id INTEGER NOT NULL,
        reply_to_message_id INTEGER,
        text TEXT,
        parse_mode TEXT,
        severity TEXT,
        source TEXT,
        title TEXT,
        fields_json TEXT,
        attachments_json TEXT,
        prompt_id TEXT,
        silent INTEGER NOT NULL DEFAULT 0,
        suppressed_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE dedupe_state (
        chat_id INTEGER NOT NULL,
        dedupe_key TEXT NOT NULL,
        last_sent_at INTEGER NOT NULL,
        cooldown_ms INTEGER NOT NULL,
        suppressed_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, dedupe_key)
      );
      INSERT INTO bot_state (key, value, updated_at) VALUES ('last_update_id', '4242', 1700000000000);
      INSERT INTO receivers (user_id, username, first_name, last_name, registered_at, muted_until_ms)
        VALUES (777, 'legacy_user', 'Legacy', 'User', 1700000000000, NULL);
      PRAGMA user_version = 1;
    `);
    v1Db.close();

    const upgraded = openPulsegramDatabase(ws.dir);
    dbs.push(upgraded);
    expect(upgraded.schemaVersion).toBe(2);
    expect(LATEST_SCHEMA_VERSION).toBe(2);

    const repos = createRepositories(upgraded);
    expect(repos.getLastUpdateId()).toBe(4242);
    expect(repos.getReceiverById(777)?.username).toBe("legacy_user");

    repos.setUserState(777, "theme", "dark");
    expect(repos.getUserState(777, "theme")).toBe("dark");
  });

  it("supports user_state CRUD, persistence, pre-registration storage, and retains state on removeReceiver", () => {
    const { ws, database, repos } = openTestDb();
    const preRegUserId = 88_001;

    // Pre-registration user (no row in receivers)
    expect(repos.isReceiverRegistered(preRegUserId)).toBe(false);
    expect(repos.getUserState(preRegUserId, "onboarding")).toBeUndefined();

    const complexValue = {
      step: 2,
      tags: ["alpha", "عربي"],
      nested: { active: true, score: null },
    };
    repos.setUserState(preRegUserId, "onboarding", complexValue);
    repos.setUserState(preRegUserId, "count", 3);
    repos.setUserState(preRegUserId, "flag", false);
    repos.setUserState(preRegUserId, "nullable", null);

    expect(repos.getUserState(preRegUserId, "onboarding")).toEqual(
      complexValue
    );
    expect(repos.getUserState(preRegUserId, "count")).toBe(3);
    expect(repos.getUserState(preRegUserId, "flag")).toBe(false);
    expect(repos.getUserState(preRegUserId, "nullable")).toBeNull();
    expect(repos.getAllUserState(preRegUserId)).toEqual({
      count: 3,
      flag: false,
      nullable: null,
      onboarding: complexValue,
    });

    // Update existing key
    repos.setUserState(preRegUserId, "count", 4);
    expect(repos.getUserState(preRegUserId, "count")).toBe(4);

    // Register and then remove receiver; user_state must remain intact
    repos.upsertReceiver({ userId: preRegUserId, username: "pre_reg" });
    expect(repos.removeReceiver(preRegUserId).removed).toBe(true);
    expect(repos.getUserState(preRegUserId, "onboarding")).toEqual(
      complexValue
    );

    // Persist across reopen
    database.close();
    const reopened = openPulsegramDatabase(ws.dir);
    dbs.push(reopened);
    const reopenedRepos = createRepositories(reopened);
    expect(reopenedRepos.getUserState(preRegUserId, "onboarding")).toEqual(
      complexValue
    );

    // Delete single key
    expect(reopenedRepos.deleteUserState(preRegUserId, "flag")).toBe(true);
    expect(reopenedRepos.deleteUserState(preRegUserId, "flag")).toBe(false);
    expect(reopenedRepos.getUserState(preRegUserId, "flag")).toBeUndefined();

    // Clear remaining keys
    expect(reopenedRepos.clearUserState(preRegUserId)).toBe(3);
    expect(reopenedRepos.clearUserState(preRegUserId)).toBe(0);
    expect(reopenedRepos.getAllUserState(preRegUserId)).toEqual({});
  });

  it("validates user_state userId, key length, JSON serializability, and 64KB UTF-8 byte limit", () => {
    const { repos } = openTestDb();

    expect(() => {
      repos.setUserState(0, "k", "v");
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(-5, "k", "v");
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(1.5, "k", "v");
    }).toThrow(PulsegramError);

    expect(() => {
      repos.setUserState(10, "", "v");
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(10, "   ", "v");
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(10, "k".repeat(MAX_USER_STATE_KEY_LENGTH + 1), "v");
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(10, "k".repeat(MAX_USER_STATE_KEY_LENGTH), "ok");
    }).not.toThrow();

    expect(() => {
      repos.setUserState(10, "undef", undefined);
    }).toThrow(PulsegramError);
    expect(() => {
      repos.setUserState(10, "bigint", 10n);
    }).toThrow(PulsegramError);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => {
      repos.setUserState(10, "circular", circular);
    }).toThrow(PulsegramError);

    // Exact 65,536-byte JSON string (2 quotes + 65,534 ASCII bytes) succeeds
    const exactMax = "a".repeat(MAX_USER_STATE_VALUE_BYTES - 2);
    expect(() => {
      repos.setUserState(10, "max", exactMax);
    }).not.toThrow();
    expect(repos.getUserState(10, "max")).toBe(exactMax);

    // 65,537 bytes fails
    const overMax = "a".repeat(MAX_USER_STATE_VALUE_BYTES - 1);
    expect(() => {
      repos.setUserState(10, "over", overMax);
    }).toThrow(PulsegramError);

    // Multi-byte UTF-8 overflow (each Arabic char is 2 bytes in UTF-8)
    const multiByteOver = "م".repeat(MAX_USER_STATE_VALUE_BYTES / 2);
    expect(() => {
      repos.setUserState(10, "utf8_over", multiByteOver);
    }).toThrow(PulsegramError);
  });

  it("expires only the targeted pending prompt via expirePromptIfPending", () => {
    const { repos } = openTestDb();

    const p1 = repos.createPrompt({
      chatId: 101,
      text: "First prompt",
      expiresAt: Date.now() + 60_000,
    });
    const p2 = repos.createPrompt({
      chatId: 202,
      text: "Other chat prompt",
      expiresAt: Date.now() - 1000,
    });

    // Wrong chatId does not expire p1
    expect(repos.expirePromptIfPending(p1.id, { chatId: 999 })).toBeNull();
    expect(repos.getPromptById(p1.id)?.status).toBe("pending");

    // Targeted expire via shortId + matching chatId updates only p1 to timed_out
    const expired = repos.expirePromptIfPending(p1.shortId, { chatId: 101 });
    expect(expired?.id).toBe(p1.id);
    expect(expired?.status).toBe("timed_out");

    // Second call returns null because p1 is no longer pending
    expect(repos.expirePromptIfPending(p1.id, { chatId: 101 })).toBeNull();

    // Unrelated chat's prompt (even past expiresAt) remains untouched
    expect(repos.getPromptById(p2.id)?.status).toBe("pending");
  });

  it("checkDedupe does not poison cooldown until recordDedupeDelivered is called", () => {
    const { repos } = openTestDb();
    const chatId = 303;
    const key = "disk-alert";
    const cooldownMs = 60_000;
    const t0 = 1_000_000;

    // First check (no prior delivery) does not record last_sent_at
    const c1 = repos.checkDedupe(chatId, key, cooldownMs, t0);
    expect(c1).toEqual({
      suppressed: false,
      suppressedCount: 0,
      previousSuppressedCount: 0,
    });

    // Second check right after (simulating failed delivery) is STILL not suppressed
    const c2 = repos.checkDedupe(chatId, key, cooldownMs, t0 + 100);
    expect(c2).toEqual({
      suppressed: false,
      suppressedCount: 0,
      previousSuppressedCount: 0,
    });

    // Once delivery succeeds and is recorded, subsequent checks within cooldown are suppressed
    repos.recordDedupeDelivered(chatId, key, cooldownMs, t0 + 100);
    const c3 = repos.checkDedupe(chatId, key, cooldownMs, t0 + 500);
    expect(c3).toEqual({
      suppressed: true,
      suppressedCount: 1,
      previousSuppressedCount: 0,
    });

    // After cooldown expires, checkDedupe returns previousSuppressedCount without resetting it
    const c4 = repos.checkDedupe(
      chatId,
      key,
      cooldownMs,
      t0 + cooldownMs + 200
    );
    expect(c4).toEqual({
      suppressed: false,
      suppressedCount: 0,
      previousSuppressedCount: 1,
    });

    // If that post-cooldown delivery ALSO fails, a retry still sees previousSuppressedCount = 1
    const c5 = repos.checkDedupe(
      chatId,
      key,
      cooldownMs,
      t0 + cooldownMs + 300
    );
    expect(c5).toEqual({
      suppressed: false,
      suppressedCount: 0,
      previousSuppressedCount: 1,
    });

    // Recording delivery resets suppressed_count to 0 and starts a fresh cooldown
    repos.recordDedupeDelivered(chatId, key, cooldownMs, t0 + cooldownMs + 300);
    const c6 = repos.checkDedupe(
      chatId,
      key,
      cooldownMs,
      t0 + cooldownMs + 400
    );
    expect(c6).toEqual({
      suppressed: true,
      suppressedCount: 1,
      previousSuppressedCount: 0,
    });
  });
});
