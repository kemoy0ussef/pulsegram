import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveConfig } from "../../src/core/config.js";
import { createLogger } from "../../src/core/logger.js";
import {
  acquireDaemonLock,
  releaseDaemonLock,
} from "../../src/hub/lifecycle.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { abortableSleep } from "../../src/telegram/retry.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const OWNER_ID = 42_000;
const SECOND_ID = 42_001;
const REG_PASSWORD = "test-reg-password-123";
let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const workspaces: TempWorkspace[] = [];

const HealthResponseSchema = z.object({
  ok: z.boolean(),
  pid: z.number(),
});

const SendMessageResponseSchema = z.object({
  chatId: z.number(),
  messageId: z.string().nullable(),
  telegramMessageId: z.number().nullable(),
  suppressed: z.boolean(),
  suppressedCount: z.number(),
  muted: z.boolean(),
  promptId: z.string().nullable(),
  shortId: z.string().nullable(),
});

const CreatePromptResponseSchema = z.object({
  chatId: z.number(),
  promptId: z.string(),
  shortId: z.string(),
  telegramMessageId: z.number(),
});

const WaitPromptResponseSchema = z.object({
  status: z.string(),
  timedOutWait: z.boolean(),
  prompt: z.object({
    answerValue: z.string().nullable(),
    answerSource: z.string().nullable(),
  }),
});

const WaitMessageResponseSchema = z.object({
  status: z.string(),
  replies: z.array(z.object({ text: z.string().nullable() })),
});

const startTestDaemon = async (
  wsDir?: string,
  extra?: {
    readonly sweeperIntervalMs?: number | undefined;
    readonly seedOwner?: boolean | undefined;
    readonly adminUserId?: number | undefined;
    readonly registrationPassword?: string | undefined;
    readonly passwordEntryTtlMs?: number | undefined;
  }
): Promise<{ readonly daemon: HubDaemon; readonly dataDir: string }> => {
  const dir =
    wsDir ??
    (() => {
      const ws = createTempWorkspace("pulsegram-hub-");
      workspaces.push(ws);
      return ws.dir;
    })();

  const config = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: extra?.registrationPassword ?? REG_PASSWORD,
    adminUserId: extra?.adminUserId,
    hubHost: "127.0.0.1",
    dataDir: dir,
    apiBaseUrl: mockServer.baseUrl,
    env: {},
  });

  const daemon = await startHubDaemon({
    config,
    listenPort: 0,
    logger: createLogger({ level: "silent" }),
    pollTimeoutSeconds: 1,
    sweeperIntervalMs: extra?.sweeperIntervalMs ?? 50,
    sseHeartbeatMs: 5000,
    passwordEntryTtlMs: extra?.passwordEntryTtlMs,
  });
  if (extra?.seedOwner !== false) {
    daemon.repos.upsertReceiver({
      userId: OWNER_ID,
      username: "owner",
      firstName: "Owner",
    });
  }
  activeDaemons.push(daemon);
  return { daemon, dataDir: dir };
};

const apiFetch = async (
  daemon: HubDaemon,
  route: string,
  init: RequestInit = {},
  includeAuth = true
): Promise<Response> => {
  const headers = new Headers(init.headers);
  if (includeAuth) {
    headers.set("authorization", `Bearer ${daemon.hubSecret}`);
  }
  return await fetch(`${daemon.hubUrl}${route}`, { ...init, headers });
};

const postJson = async (
  daemon: HubDaemon,
  route: string,
  payload: unknown
): Promise<Response> =>
  await apiFetch(daemon, route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

const readJson = async <S extends z.ZodType>(
  res: Response,
  schema: S
): Promise<z.infer<S>> => {
  const raw: unknown = await res.json();
  return schema.parse(raw);
};

const postAndRead = async <S extends z.ZodType>(
  daemon: HubDaemon,
  route: string,
  payload: unknown,
  schema: S
): Promise<z.infer<S>> => {
  const res = await postJson(daemon, route, payload);
  expect(res.status).toBe(200);
  return await readJson(res, schema);
};

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 3000,
  label?: string
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<void> => {
    if (predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        label === undefined
          ? "Timed out waiting for condition"
          : `Timed out waiting for condition: ${label}`
      );
    }
    await abortableSleep(20);
    await check();
  };
  await check();
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer({ mockPollCapMs: 120 });
});

afterEach(async () => {
  const toClose = activeDaemons.splice(0);
  await Promise.all(
    toClose.map(async (d) => {
      await d.close();
    })
  );
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
  mockServer.reset();
});

afterAll(async () => {
  await mockServer.close();
});

describe("Hub Daemon integration", () => {
  it("enforces Bearer auth while keeping /v1/health open and streams SSE events", async () => {
    const { daemon } = await startTestDaemon();

    const healthRes = await apiFetch(daemon, "/v1/health", {}, false);
    expect(healthRes.status).toBe(200);
    const health = await readJson(healthRes, HealthResponseSchema);
    expect(health.ok).toBe(true);
    expect(health.pid).toBe(process.pid);

    const unauthRes = await apiFetch(daemon, "/v1/status", {}, false);
    expect(unauthRes.status).toBe(401);

    const sseAbort = new AbortController();
    const sseRes = await apiFetch(daemon, "/v1/events", {
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();

    mockServer.pushUpdate({
      update_id: 1001,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "sse ping",
      },
    });

    const decoder = new TextDecoder();
    let collected = "";
    const readUntilEvent = async (): Promise<void> => {
      if (reader === undefined) {
        return;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        return;
      }
      if (chunk.value instanceof Uint8Array) {
        collected += decoder.decode(chunk.value, { stream: true });
      }
      if (!collected.includes("event: message.received")) {
        await readUntilEvent();
      }
    };
    await readUntilEvent();
    sseAbort.abort();
    expect(collected).toContain("sse ping");
  });

  it("enforces strict owner security boundary and persists poller offset across restarts", async () => {
    const { daemon, dataDir } = await startTestDaemon();

    // Unauthorized user & group chat updates must be dropped before storage
    mockServer.pushUpdate({
      update_id: 2001,
      message: {
        message_id: 10,
        date: 1_700_000_000,
        chat: { id: 999_999, type: "private" },
        from: { id: 999_999, is_bot: false, first_name: "Intruder" },
        text: "steal secrets",
      },
    });
    mockServer.pushUpdate({
      update_id: 2002,
      message: {
        message_id: 11,
        date: 1_700_000_001,
        chat: { id: -100_123, type: "group" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "group message",
      },
    });
    mockServer.pushUpdate({
      update_id: 2003,
      message: {
        message_id: 12,
        date: 1_700_000_002,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "legit owner msg",
      },
    });

    await waitForCondition(() => daemon.repos.getLastUpdateId() === 2003);

    const msgs = daemon.repos.listMessages({ direction: "inbound" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.text).toBe("legit owner msg");

    // Restart daemon using the same dataDir — update 2003 must not be replayed
    await daemon.close();
    activeDaemons.pop();

    const { daemon: restarted } = await startTestDaemon(dataDir);
    expect(restarted.repos.getLastUpdateId()).toBe(2003);
    expect(restarted.repos.listMessages({ direction: "inbound" })).toHaveLength(
      1
    );
  });

  it("resolves inline button callbacks, strips buttons, and handles stale late taps", async () => {
    const { daemon } = await startTestDaemon();

    const created = await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: OWNER_ID,
        text: "Approve release?",
        buttons: [
          { label: "Approve", value: "approve" },
          { label: "Reject", value: "reject" },
        ],
        ttlMs: 30_000,
      },
      CreatePromptResponseSchema
    );

    const waitPromise = apiFetch(
      daemon,
      `/v1/prompts/${created.promptId}/wait?timeoutMs=5000`
    );

    mockServer.pushUpdate({
      update_id: 3001,
      callback_query: {
        id: "cb_1",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: `pg:${created.shortId}:0`,
        message: {
          message_id: created.telegramMessageId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    const waitRes = await waitPromise;
    const waitBody = await readJson(waitRes, WaitPromptResponseSchema);
    expect(waitBody.status).toBe("answered");
    expect(waitBody.prompt.answerValue).toBe("approve");
    expect(waitBody.prompt.answerSource).toBe("button");

    await waitForCondition(() =>
      mockServer.calls.some((c) => c.method === "editMessageText")
    );

    // Late stale tap on the same button
    mockServer.pushUpdate({
      update_id: 3002,
      callback_query: {
        id: "cb_late",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: `pg:${created.shortId}:1`,
        message: {
          message_id: created.telegramMessageId,
          date: 1_700_000_001,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    await waitForCondition(
      () =>
        mockServer.calls.filter((c) => c.method === "answerCallbackQuery")
          .length >= 2
    );
    const lateAnswer = mockServer.calls.findLast(
      (c) => c.method === "answerCallbackQuery"
    );
    expect(lateAnswer?.body?.text).toContain("اتقفل خلاص");
  });

  it("handles swipe-reply, unambiguous unreplied text, and ambiguous multi-prompt warning", async () => {
    const { daemon } = await startTestDaemon();

    const p1 = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Prompt One", ttlMs: 30_000 },
      CreatePromptResponseSchema
    );
    const p2 = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Prompt Two", ttlMs: 30_000 },
      CreatePromptResponseSchema
    );

    // Un-replied text while 2 prompts are pending -> must NOT resolve either, bot warns owner
    mockServer.pushUpdate({
      update_id: 4001,
      message: {
        message_id: 50,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "ambiguous answer",
      },
    });

    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("في 2 طلبات مستنيين ردك")
      )
    );
    expect(daemon.repos.getPromptById(p1.promptId)?.status).toBe("pending");
    expect(daemon.repos.getPromptById(p2.promptId)?.status).toBe("pending");

    // Swipe-reply to p1 resolves p1 specifically
    mockServer.pushUpdate({
      update_id: 4002,
      message: {
        message_id: 51,
        date: 1_700_000_001,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "answer one",
        reply_to_message: {
          message_id: p1.telegramMessageId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    await waitForCondition(
      () => daemon.repos.getPromptById(p1.promptId)?.status === "answered"
    );
    expect(daemon.repos.getPromptById(p1.promptId)?.answerSource).toBe("reply");

    // Now only p2 is pending -> un-replied text resolves p2 cleanly
    mockServer.pushUpdate({
      update_id: 4003,
      message: {
        message_id: 52,
        date: 1_700_000_002,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "answer two",
      },
    });

    await waitForCondition(
      () => daemon.repos.getPromptById(p2.promptId)?.status === "answered"
    );
    expect(daemon.repos.getPromptById(p2.promptId)?.answerSource).toBe(
      "unreplied"
    );
  });

  it("decouples waitTimeoutMs from ttlMs and expires prompts via hub sweeper", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      sweeperIntervalMs: 30,
    });

    const created = await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: OWNER_ID,
        text: "Long-lived prompt",
        buttons: [{ label: "OK", value: "ok" }],
        ttlMs: 350,
      },
      CreatePromptResponseSchema
    );

    // Short wait (80ms) returns pending without expiring the prompt
    const waitRes = await apiFetch(
      daemon,
      `/v1/prompts/${created.promptId}/wait?timeoutMs=80`
    );
    const waitData = await readJson(waitRes, WaitPromptResponseSchema);
    expect(waitData.status).toBe("pending");
    expect(waitData.timedOutWait).toBe(true);
    expect(daemon.repos.getPromptById(created.promptId)?.status).toBe(
      "pending"
    );

    // Sweeper expires prompt after ttlMs and edits Telegram message to strip buttons
    await waitForCondition(
      () => daemon.repos.getPromptById(created.promptId)?.status === "timed_out"
    );
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "editMessageText" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("انتهى الوقت")
      )
    );
  });

  it("supports deferred GET /v1/messages/:id/wait for both already-arrived and live replies", async () => {
    const { daemon } = await startTestDaemon();

    const sent = await postAndRead(
      daemon,
      "/v1/messages",
      { to: OWNER_ID, text: "Nightly backup complete" },
      SendMessageResponseSchema
    );
    expect(sent.telegramMessageId).not.toBeNull();
    const tgId = sent.telegramMessageId ?? 0;

    // Start waiting BEFORE reply arrives
    const liveWaitPromise = apiFetch(
      daemon,
      `/v1/messages/${String(tgId)}/wait?to=${String(OWNER_ID)}&timeoutMs=3000`
    );

    mockServer.pushUpdate({
      update_id: 5001,
      message: {
        message_id: 70,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "thanks!",
        reply_to_message: {
          message_id: tgId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    const liveWaitRes = await liveWaitPromise;
    const liveResult = await readJson(liveWaitRes, WaitMessageResponseSchema);
    expect(liveResult.status).toBe("replied");
    expect(liveResult.replies[0]?.text).toBe("thanks!");

    // Calling wait again returns immediately from SQLite
    const cachedRes = await apiFetch(
      daemon,
      `/v1/messages/${String(tgId)}/wait?to=${String(OWNER_ID)}&timeoutMs=500`
    );
    const cached = await readJson(cachedRes, WaitMessageResponseSchema);
    expect(cached.status).toBe("replied");
    expect(cached.replies[0]?.text).toBe("thanks!");
  });

  it("handles slash commands (/ping, /mute, /unmute, /pending, /cancel, /history, /help) and dedupe", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
    });

    const sendCmd = async (updateId: number, text: string) => {
      mockServer.pushUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
          from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
          text,
        },
      });
      await waitForCondition(() => daemon.repos.getLastUpdateId() === updateId);
    };

    await sendCmd(6001, "/ping");
    await sendCmd(6002, "/help");
    await sendCmd(6003, "/mute 30m");

    expect(daemon.repos.getReceiverMutedUntil(OWNER_ID)).not.toBeNull();

    // Non-critical alert is muted
    const mutedRes = await postAndRead(
      daemon,
      "/v1/messages",
      { to: OWNER_ID, text: "routine info", level: "info" },
      SendMessageResponseSchema
    );
    expect(mutedRes.muted).toBe(true);

    // Critical alert bypasses mute
    const critRes = await postAndRead(
      daemon,
      "/v1/messages",
      { to: OWNER_ID, text: "server down", level: "critical" },
      SendMessageResponseSchema
    );
    expect(critRes.muted).toBe(false);
    expect(critRes.telegramMessageId).toBeGreaterThan(0);

    // force: true bypasses mute
    const forcedRes = await postAndRead(
      daemon,
      "/v1/messages",
      { to: OWNER_ID, text: "forced info", level: "info", force: true },
      SendMessageResponseSchema
    );
    expect(forcedRes.muted).toBe(false);

    await sendCmd(6004, "/unmute");
    expect(daemon.repos.getReceiverMutedUntil(OWNER_ID)).toBeNull();

    // Dedupe cooldown suppression
    const d1 = await postAndRead(
      daemon,
      "/v1/messages",
      {
        to: OWNER_ID,
        text: "CPU high",
        dedupeKey: "cpu-high",
        cooldownMs: 60_000,
      },
      SendMessageResponseSchema
    );
    expect(d1.suppressed).toBe(false);

    const d2 = await postAndRead(
      daemon,
      "/v1/messages",
      {
        to: OWNER_ID,
        text: "CPU high",
        dedupeKey: "cpu-high",
        cooldownMs: 60_000,
      },
      SendMessageResponseSchema
    );
    expect(d2.suppressed).toBe(true);
    expect(d2.suppressedCount).toBe(1);

    // Pending & cancel via slash commands
    const pRes = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Cancel me" },
      CreatePromptResponseSchema
    );
    await sendCmd(6005, "/pending");
    await sendCmd(6006, `/cancel ${pRes.shortId}`);
    expect(daemon.repos.getPromptById(pRes.promptId)?.status).toBe("cancelled");

    await sendCmd(6007, "/history 3");
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("آخر الرسايل")
      )
    );
  });

  it("uploads files via local filePath and multipart/form-data, and downloads via /v1/files/:fileId", async () => {
    const { daemon, dataDir } = await startTestDaemon();

    const localFile = path.join(dataDir, "sample.txt");
    writeFileSync(localFile, "local file payload", "utf-8");

    const jsonUploadRes = await postJson(daemon, "/v1/messages/file", {
      to: OWNER_ID,
      filePath: localFile,
      kind: "document",
      caption: "From disk",
    });
    expect(jsonUploadRes.status).toBe(200);

    const form = new FormData();
    form.append("to", String(OWNER_ID));
    form.append(
      "file",
      new Blob(["multipart buffer content"], { type: "text/plain" }),
      "buf.txt"
    );
    form.append("kind", "document");
    form.append("caption", "From multipart");

    const multiRes = await apiFetch(daemon, "/v1/messages/file", {
      method: "POST",
      body: form,
    });
    expect(multiRes.status).toBe(200);
    expect(
      mockServer.calls.filter((c) => c.method === "sendDocument")
    ).toHaveLength(2);

    mockServer.registerFile("owner_file_1", "docs/note.txt", "hello owner");
    const dlRes = await apiFetch(daemon, "/v1/files/owner_file_1");
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("x-pulsegram-file-path")).toBe("docs/note.txt");
    expect(await dlRes.text()).toBe("hello owner");
  });

  it("enforces atomic daemon lockfile contention and reclaims stale dead-PID locks", async () => {
    const ws = createTempWorkspace("pulsegram-lock-");
    workspaces.push(ws);
    const deadHubUrl = "http://127.0.0.1:1";

    const first = await acquireDaemonLock(ws.dir, deadHubUrl, {
      pid: process.pid,
      startedAt: Date.now(),
      host: "127.0.0.1",
      port: 47_821,
    });
    expect(first).toBe(true);

    // Concurrent acquisition while owner PID is alive must fail
    const second = await acquireDaemonLock(ws.dir, deadHubUrl, {
      pid: process.pid,
      startedAt: Date.now(),
      host: "127.0.0.1",
      port: 47_821,
    });
    expect(second).toBe(false);

    releaseDaemonLock(ws.dir, process.pid);

    // Write a stale lock with a dead PID and expired timestamp -> must be reclaimed
    const staleAcquired = await acquireDaemonLock(ws.dir, deadHubUrl, {
      pid: 999_999_999,
      startedAt: Date.now() - 60_000,
      host: "127.0.0.1",
      port: 47_821,
    });
    expect(staleAcquired).toBe(true);

    const reclaimed = await acquireDaemonLock(
      ws.dir,
      deadHubUrl,
      {
        pid: process.pid,
        startedAt: Date.now(),
        host: "127.0.0.1",
        port: 47_821,
      },
      1000
    );
    expect(reclaimed).toBe(true);
    releaseDaemonLock(ws.dir, process.pid);
  });

  it("cleans up orphaned prompt row when Telegram sendMessage fails on POST /v1/prompts", async () => {
    const { daemon } = await startTestDaemon();

    mockServer.queueError("sendMessage", {
      statusCode: 400,
      errorCode: 400,
      description: "Bad Request: chat not found",
    });

    const res = await postJson(daemon, "/v1/prompts", {
      to: OWNER_ID,
      text: "Will fail to send",
      buttons: [{ label: "Yes", value: "yes" }],
    });
    expect(res.status).toBe(502);
    expect(daemon.repos.countPendingPrompts()).toBe(0);
    expect(daemon.repos.listPrompts()).toHaveLength(0);
  });

  it("returns 400 VALIDATION_ERROR for malformed multipart buttons or level fields", async () => {
    const { daemon } = await startTestDaemon();

    const badButtonsForm = new FormData();
    badButtonsForm.append("to", String(OWNER_ID));
    badButtonsForm.append(
      "file",
      new Blob(["content"], { type: "text/plain" }),
      "test.txt"
    );
    badButtonsForm.append("buttons", "{not valid json");

    const badButtonsRes = await apiFetch(daemon, "/v1/messages/file", {
      method: "POST",
      body: badButtonsForm,
    });
    expect(badButtonsRes.status).toBe(400);
    const badButtonsBody = await readJson(
      badButtonsRes,
      z.object({ error: z.object({ code: z.string(), message: z.string() }) })
    );
    expect(badButtonsBody.error.code).toBe("VALIDATION_ERROR");

    const badLevelForm = new FormData();
    badLevelForm.append("to", String(OWNER_ID));
    badLevelForm.append(
      "file",
      new Blob(["content"], { type: "text/plain" }),
      "test.txt"
    );
    badLevelForm.append("level", "not_a_level");

    const badLevelRes = await apiFetch(daemon, "/v1/messages/file", {
      method: "POST",
      body: badLevelForm,
    });
    expect(badLevelRes.status).toBe(400);
    const badLevelBody = await readJson(
      badLevelRes,
      z.object({ error: z.object({ code: z.string(), message: z.string() }) })
    );
    expect(badLevelBody.error.code).toBe("VALIDATION_ERROR");
  });

  it("cancels all pending prompts via POST /v1/prompts/cancel-all", async () => {
    const { daemon } = await startTestDaemon();

    await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: OWNER_ID,
        text: "Pending A",
        buttons: [{ label: "A", value: "a" }],
      },
      CreatePromptResponseSchema
    );
    await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: OWNER_ID,
        text: "Pending B",
        buttons: [{ label: "B", value: "b" }],
      },
      CreatePromptResponseSchema
    );
    expect(daemon.repos.countPendingPrompts()).toBe(2);

    const cancelAll = await postAndRead(
      daemon,
      "/v1/prompts/cancel-all",
      {},
      z.object({
        cancelledCount: z.number(),
        prompts: z.array(z.object({ id: z.string(), status: z.string() })),
      })
    );
    expect(cancelAll.cancelledCount).toBe(2);
    expect(cancelAll.prompts).toHaveLength(2);
    expect(cancelAll.prompts.every((p) => p.status === "cancelled")).toBe(true);
    expect(daemon.repos.countPendingPrompts()).toBe(0);
  });

  it("returns HTTP 400 VALIDATION_ERROR when POST /v1/messages/file references a missing local file", async () => {
    const { daemon, dataDir } = await startTestDaemon();

    const res = await apiFetch(daemon, "/v1/messages/file", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: OWNER_ID,
        filePath: path.join(dataDir, "does-not-exist-12345.txt"),
        kind: "document",
      }),
    });
    expect(res.status).toBe(400);
    const body = await readJson(
      res,
      z.object({ error: z.object({ code: z.string(), message: z.string() }) })
    );
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("preserves alert metadata with oversizeMode='document', syncs edit/delete in SQLite, strips buttons when editOnClose=false, and routes slash replies to prompts", async () => {
    const { daemon, dataDir } = await startTestDaemon();

    // 1. Alert under 4096 chars with oversizeMode="document" keeps HTML alert formatting
    await postAndRead(
      daemon,
      "/v1/messages",
      {
        to: OWNER_ID,
        text: "Short body",
        level: "warn",
        title: "Disk Alert",
        source: "monitor",
        fields: { host: "prod-1" },
        oversizeMode: "document",
      },
      SendMessageResponseSchema
    );
    const shortCall = mockServer.calls.findLast(
      (c) => c.method === "sendMessage"
    );
    expect(shortCall?.body?.text).toContain("Disk Alert");
    expect(shortCall?.body?.text).toContain("prod-1");

    // 2. Oversize alert with oversizeMode="document" includes alert metadata in document
    const hugeBody = "log line\n".repeat(600);
    await postAndRead(
      daemon,
      "/v1/messages",
      {
        to: OWNER_ID,
        text: hugeBody,
        level: "error",
        title: "Crash Dump",
        source: "worker-1",
        fields: { code: "E_BOOM" },
        oversizeMode: "document",
        oversizeFilename: "crash.txt",
      },
      SendMessageResponseSchema
    );
    const docCall = mockServer.calls.findLast(
      (c) => c.method === "sendDocument"
    );
    const docRaw = docCall?.rawBody.toString("utf-8") ?? "";
    expect(docRaw).toContain("[خطأ] Crash Dump");
    expect(docRaw).toContain("المصدر: worker-1");
    expect(docRaw).toContain("E_BOOM");

    // 3. PATCH updates prompt text and DELETE removes row from SQLite
    const createdPrompt = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Original prompt", ttlMs: 30_000 },
      CreatePromptResponseSchema
    );
    const patchRes = await apiFetch(
      daemon,
      `/v1/messages/${String(createdPrompt.telegramMessageId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: OWNER_ID, text: "Edited prompt text" }),
      }
    );
    expect(patchRes.status).toBe(200);
    expect(daemon.repos.getPromptById(createdPrompt.promptId)?.text).toBe(
      "Edited prompt text"
    );

    // Explicit swipe-reply with "/" path answers the prompt rather than triggering unknown command
    mockServer.pushUpdate({
      update_id: 7001,
      message: {
        message_id: 7001,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "/var/log/app",
        reply_to_message: {
          message_id: createdPrompt.telegramMessageId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });
    await waitForCondition(
      () =>
        daemon.repos.getPromptById(createdPrompt.promptId)?.status ===
        "answered"
    );
    expect(daemon.repos.getPromptById(createdPrompt.promptId)?.answerText).toBe(
      "/var/log/app"
    );

    const delRes = await apiFetch(
      daemon,
      `/v1/messages/${String(createdPrompt.telegramMessageId)}?to=${String(OWNER_ID)}`,
      { method: "DELETE" }
    );
    expect(delRes.status).toBe(200);
    expect(
      daemon.repos.getMessageByTelegramId(
        createdPrompt.telegramMessageId,
        OWNER_ID
      )
    ).toBeNull();

    // 4. File prompt (editOnClose=false by default) still strips buttons on cancel
    const localFile = path.join(dataDir, "btn.txt");
    writeFileSync(localFile, "file with buttons", "utf-8");
    const filePrompt = await postAndRead(
      daemon,
      "/v1/messages/file",
      {
        to: OWNER_ID,
        filePath: localFile,
        caption: "Approve file?",
        buttons: [{ label: "OK", value: "ok" }],
      },
      SendMessageResponseSchema
    );
    expect(filePrompt.promptId).not.toBeNull();
    const cancelRes = await postJson(
      daemon,
      `/v1/prompts/${filePrompt.promptId ?? ""}/cancel`,
      {}
    );
    expect(cancelRes.status).toBe(200);
    expect(
      mockServer.calls.some((c) => c.method === "editMessageReplyMarkup")
    ).toBe(true);

    // 5. Captionless media does not resolve pending prompt with empty string
    const textPrompt = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Send text answer", ttlMs: 30_000 },
      CreatePromptResponseSchema
    );
    mockServer.pushUpdate({
      update_id: 7002,
      message: {
        message_id: 7002,
        date: 1_700_000_001,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        photo: [
          {
            file_id: "photo_1",
            file_unique_id: "u_photo_1",
            width: 100,
            height: 100,
          },
        ],
      },
    });
    await waitForCondition(() => daemon.repos.getLastUpdateId() === 7002);
    expect(daemon.repos.getPromptById(textPrompt.promptId)?.status).toBe(
      "pending"
    );
  });

  it("rejects JSON filePath uploads on non-local hub configurations while accepting multipart/form-data", async () => {
    const ws = createTempWorkspace("pulsegram-remote-hub-");
    workspaces.push(ws);
    const config = resolveConfig({
      botToken: mockServer.botToken,
      registrationPassword: REG_PASSWORD,
      hubHost: "127.0.0.1",
      hubUrl: "https://hub.example.com",
      dataDir: ws.dir,
      apiBaseUrl: mockServer.baseUrl,
      env: {},
    });
    const daemon = await startHubDaemon({
      config,
      listenPort: 0,
      logger: createLogger({ level: "silent" }),
      startPoller: false,
    });
    daemon.repos.upsertReceiver({ userId: OWNER_ID, username: "owner" });
    activeDaemons.push(daemon);

    const localFile = path.join(ws.dir, "secret.txt");
    writeFileSync(localFile, "should not be read remotely", "utf-8");

    const jsonRes = await postJson(daemon, "/v1/messages/file", {
      to: OWNER_ID,
      filePath: localFile,
      kind: "document",
    });
    expect(jsonRes.status).toBe(400);
    const errBody = await readJson(
      jsonRes,
      z.object({ error: z.object({ code: z.string(), message: z.string() }) })
    );
    expect(errBody.error.code).toBe("VALIDATION_ERROR");
    expect(errBody.error.message).toMatch(/local hubs/iu);

    const form = new FormData();
    form.append("to", String(OWNER_ID));
    form.append(
      "file",
      new Blob(["remote multipart ok"], { type: "text/plain" }),
      "remote.txt"
    );
    const multiRes = await apiFetch(daemon, "/v1/messages/file", {
      method: "POST",
      body: form,
    });
    expect(multiRes.status).toBe(200);
  });

  it("supports password self-registration (/start and /start <pw>), deletes password messages, locks out brute-force, and supports /leave", async () => {
    const { daemon } = await startTestDaemon(undefined, { seedOwner: false });

    // Unregistered recipient cannot be messaged (403 AUTH_ERROR)
    const blockedRes = await postJson(daemon, "/v1/messages", {
      to: OWNER_ID,
      text: "should fail",
    });
    expect(blockedRes.status).toBe(403);
    const blockedErr = await readJson(
      blockedRes,
      z.object({ error: z.object({ code: z.string() }) })
    );
    expect(blockedErr.error.code).toBe("AUTH_ERROR");

    // Two-step flow for OWNER_ID: /start -> prompt -> wrong pw -> right pw
    mockServer.pushUpdate({
      update_id: 8001,
      message: {
        message_id: 1,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Alice",
          username: "alice",
        },
        text: "/start",
      },
    });
    await waitForCondition(
      () =>
        daemon.repos.getRegistrationAttempt(OWNER_ID)?.awaitingPassword === true
    );
    expect(daemon.repos.isReceiverRegistered(OWNER_ID)).toBe(false);

    // Wrong password rejected & deleted
    mockServer.pushUpdate({
      update_id: 8002,
      message: {
        message_id: 2,
        date: 1_700_000_001,
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Alice",
          username: "alice",
        },
        text: "wrong-password",
      },
    });
    await waitForCondition(() => daemon.repos.getLastUpdateId() === 8002);
    expect(daemon.repos.isReceiverRegistered(OWNER_ID)).toBe(false);
    expect(mockServer.calls.some((c) => c.method === "deleteMessage")).toBe(
      true
    );

    // Right password registers Alice & deletes message
    mockServer.pushUpdate({
      update_id: 8003,
      message: {
        message_id: 3,
        date: 1_700_000_002,
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Alice",
          username: "alice",
        },
        text: REG_PASSWORD,
      },
    });
    await waitForCondition(() => daemon.repos.isReceiverRegistered(OWNER_ID));
    expect(daemon.repos.resolveReceiver("@alice")?.userId).toBe(OWNER_ID);

    // One-step flow for SECOND_ID: /start <password>
    mockServer.pushUpdate({
      update_id: 8004,
      message: {
        message_id: 1,
        date: 1_700_000_003,
        chat: { id: SECOND_ID, type: "private" },
        from: {
          id: SECOND_ID,
          is_bot: false,
          first_name: "Bob",
          username: "bob",
        },
        text: `/start ${REG_PASSWORD}`,
      },
    });
    await waitForCondition(() => daemon.repos.isReceiverRegistered(SECOND_ID));
    expect(daemon.repos.countReceivers()).toBe(2);

    // Brute-force lockout for intruder
    const intruderId = 99_999;
    for (let i = 0; i < 5; i += 1) {
      mockServer.pushUpdate({
        update_id: 8100 + i,
        message: {
          message_id: 10 + i,
          date: 1_700_000_010 + i,
          chat: { id: intruderId, type: "private" },
          from: { id: intruderId, is_bot: false, first_name: "Mallory" },
          text: `/start bad-${String(i)}`,
        },
      });
    }
    await waitForCondition(() => {
      const rec = daemon.repos.getRegistrationAttempt(intruderId);
      return rec !== null && rec.lockedUntilMs !== null;
    });
    const attempt = daemon.repos.getRegistrationAttempt(intruderId);
    expect(attempt?.lockedUntilMs).not.toBeNull();
    expect(daemon.repos.isReceiverRegistered(intruderId)).toBe(false);

    // Cross-user isolation: Alice creates a prompt; Bob CANNOT tap its button or cancel it
    const alicePrompt = await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: "@alice",
        text: "Alice only prompt",
        buttons: [{ label: "Secret", value: "secret" }],
      },
      CreatePromptResponseSchema
    );
    mockServer.pushUpdate({
      update_id: 8200,
      callback_query: {
        id: "cb_spoof",
        from: {
          id: SECOND_ID,
          is_bot: false,
          first_name: "Bob",
          username: "bob",
        },
        data: `pg:${alicePrompt.shortId}:0`,
        message: {
          message_id: alicePrompt.telegramMessageId,
          date: 1_700_000_020,
          chat: { id: SECOND_ID, type: "private" },
        },
      },
    });
    await waitForCondition(() => daemon.repos.getLastUpdateId() === 8200);
    expect(daemon.repos.getPromptById(alicePrompt.promptId)?.status).toBe(
      "pending"
    );

    // Broadcast sends to both receivers; if Alice mutes, only Bob receives
    mockServer.pushUpdate({
      update_id: 8201,
      message: {
        message_id: 20,
        date: 1_700_000_021,
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Alice",
          username: "alice",
        },
        text: "/mute 1h",
      },
    });
    await waitForCondition(
      () => daemon.repos.getReceiverMutedUntil(OWNER_ID) !== null
    );
    const bcast = await postAndRead(
      daemon,
      "/v1/messages",
      { all: true, text: "Alert for all" },
      z.object({
        total: z.number(),
        deliveredCount: z.number(),
        mutedCount: z.number(),
      })
    );
    expect(bcast.total).toBe(2);
    expect(bcast.deliveredCount).toBe(1);
    expect(bcast.mutedCount).toBe(1);

    // Alice sends /leave -> removed & her pending prompt cancelled
    mockServer.pushUpdate({
      update_id: 8202,
      message: {
        message_id: 21,
        date: 1_700_000_022,
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Alice",
          username: "alice",
        },
        text: "/leave",
      },
    });
    await waitForCondition(() => !daemon.repos.isReceiverRegistered(OWNER_ID));
    expect(daemon.repos.getPromptById(alicePrompt.promptId)?.status).toBe(
      "cancelled"
    );

    // GET /v1/receivers & DELETE /v1/receivers/:target
    const listRes = await apiFetch(daemon, "/v1/receivers");
    expect(listRes.status).toBe(200);
    const listed = await readJson(
      listRes,
      z.object({ receivers: z.array(z.object({ userId: z.number() })) })
    );
    expect(listed.receivers.map((r) => r.userId)).toEqual([SECOND_ID]);

    const delReceiverRes = await apiFetch(daemon, "/v1/receivers/@bob", {
      method: "DELETE",
    });
    expect(delReceiverRes.status).toBe(200);
    expect(daemon.repos.countReceivers()).toBe(0);
  });

  it("sets /start-only Telegram command menu, shows persistent reply keyboard, and handles inline sub-menus safely", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
    });

    await waitForCondition(
      () =>
        mockServer.calls.some((c) => {
          if (c.method !== "setMyCommands") {
            return false;
          }
          const scope = c.body?.scope;
          const commands = c.body?.commands;
          if (!isPlainRecord(scope) || scope.type !== "default") {
            return false;
          }
          if (!Array.isArray(commands) || commands.length !== 1) {
            return false;
          }
          const first: unknown = commands[0];
          return isPlainRecord(first) && first.command === "start";
        }) && mockServer.calls.some((c) => c.method === "setChatMenuButton")
    );

    const pushMessage = async (updateId: number, text: string) => {
      mockServer.pushUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: 1_700_000_100,
          chat: { id: OWNER_ID, type: "private" },
          from: { id: OWNER_ID, is_bot: false, first_name: "Alice" },
          text,
        },
      });
      await waitForCondition(() => daemon.repos.getLastUpdateId() === updateId);
    };

    const pushCallback = async (
      updateId: number,
      data: string,
      fromId = OWNER_ID
    ) => {
      mockServer.pushUpdate({
        update_id: updateId,
        callback_query: {
          id: `cb_${String(updateId)}`,
          from: { id: fromId, is_bot: false, first_name: "User" },
          data,
          message: {
            message_id: 500,
            date: 1_700_000_100,
            chat: { id: fromId, type: "private" },
          },
        },
      });
      await waitForCondition(() => daemon.repos.getLastUpdateId() === updateId);
    };

    // /menu sends persistent 2-column ReplyKeyboardMarkup
    await pushMessage(9001, "/menu");
    await waitForCondition(() =>
      mockServer.calls.some((c) => {
        if (c.method !== "sendMessage") {
          return false;
        }
        const markup = c.body?.reply_markup;
        return isPlainRecord(markup) && Array.isArray(markup.keyboard);
      })
    );

    // Create a pending unreplied prompt, then tap both "📊 الحالة" and legacy "📊 Status" -> must NOT answer the prompt
    const openPrompt = await postAndRead(
      daemon,
      "/v1/prompts",
      { to: OWNER_ID, text: "Reply with your decision" },
      CreatePromptResponseSchema
    );
    await pushMessage(9002, "📊 الحالة");
    expect(daemon.repos.getPromptById(openPrompt.promptId)?.status).toBe(
      "pending"
    );
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("البوت شغال!")
      )
    );

    const statusCallsBeforeLegacy = mockServer.calls.filter(
      (c) =>
        c.method === "sendMessage" &&
        typeof c.body?.text === "string" &&
        c.body.text.includes("البوت شغال!")
    ).length;
    await pushMessage(9012, "📊 Status");
    expect(daemon.repos.getPromptById(openPrompt.promptId)?.status).toBe(
      "pending"
    );
    await waitForCondition(
      () =>
        mockServer.calls.filter(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("البوت شغال!")
        ).length > statusCallsBeforeLegacy
    );

    // Tapping "🔕 كتم" opens duration picker; pgcmd:mute:30m sets mute; pgcmd:unmute clears it
    await pushMessage(9013, "🔕 كتم");
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("اختار عايز تكتم الإشعارات العادية")
      )
    );
    await pushCallback(9014, "pgcmd:mute:30m");
    expect(daemon.repos.getReceiverMutedUntil(OWNER_ID)).not.toBeNull();
    await pushCallback(9015, "pgcmd:unmute");
    expect(daemon.repos.getReceiverMutedUntil(OWNER_ID)).toBeNull();

    // Unregistered user tapping pgcmd:status is dropped
    const callsBeforeUnauth = mockServer.calls.filter(
      (c) => c.method === "answerCallbackQuery"
    ).length;
    await pushCallback(9016, "pgcmd:status", 777_777);
    expect(
      mockServer.calls.filter((c) => c.method === "answerCallbackQuery").length
    ).toBe(callsBeforeUnauth);

    // Cancel prompt via pgcmd:cancel:<shortId>
    await pushCallback(9017, `pgcmd:cancel:${openPrompt.shortId}`);
    expect(daemon.repos.getPromptById(openPrompt.promptId)?.status).toBe(
      "cancelled"
    );

    // History callback works
    await pushCallback(9018, "pgcmd:history:10");
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "editMessageText" &&
          typeof c.body?.text === "string" &&
          (c.body.text.includes("مفيش رسايل في السجل لسه.") ||
            c.body.text.includes("آخر الرسايل"))
      )
    );

    // Tapping "🚪 خروج" shows confirmation; leave_cancel keeps receiver registered
    await pushMessage(9019, "🚪 خروج");
    await waitForCondition(() =>
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("عايز تخرج من البوت؟")
      )
    );
    await pushCallback(9020, "pgcmd:leave_cancel");
    expect(daemon.repos.isReceiverRegistered(OWNER_ID)).toBe(true);

    // leave_yes removes receiver and removes reply keyboard
    await pushCallback(9021, "pgcmd:leave_yes");
    expect(daemon.repos.isReceiverRegistered(OWNER_ID)).toBe(false);
    await waitForCondition(() =>
      mockServer.calls.some((c) => {
        if (c.method !== "sendMessage") {
          return false;
        }
        const markup = c.body?.reply_markup;
        return isPlainRecord(markup) && markup.remove_keyboard === true;
      })
    );
  });

  it("refreshes receiver username and profile on inbound callback_query and returns it via GET /v1/receivers", async () => {
    const { daemon } = await startTestDaemon(undefined, { seedOwner: false });
    daemon.repos.upsertReceiver({
      userId: OWNER_ID,
      username: null,
      firstName: "Initial",
      lastName: null,
    });

    const created = await postAndRead(
      daemon,
      "/v1/prompts",
      {
        to: OWNER_ID,
        text: "Confirm handle refresh?",
        buttons: [{ label: "Confirm", value: "confirm" }],
        ttlMs: 30_000,
      },
      CreatePromptResponseSchema
    );

    mockServer.pushUpdate({
      update_id: 9501,
      callback_query: {
        id: "cb_profile_refresh",
        from: {
          id: OWNER_ID,
          is_bot: false,
          username: "updated_handle",
          first_name: "Updated",
          last_name: "Name",
        },
        data: `pg:${created.shortId}:0`,
        message: {
          message_id: created.telegramMessageId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    await waitForCondition(
      () =>
        daemon.repos.getReceiverById(OWNER_ID)?.username === "updated_handle"
    );

    const receiversRes = await apiFetch(daemon, "/v1/receivers");
    expect(receiversRes.status).toBe(200);
    const body = await readJson(
      receiversRes,
      z.object({
        receivers: z.array(
          z.object({
            userId: z.number(),
            username: z.string().nullable(),
            firstName: z.string().nullable(),
            lastName: z.string().nullable(),
            registeredAt: z.number(),
            mutedUntil: z.number().nullable(),
          })
        ),
      })
    );
    expect(body.receivers).toHaveLength(1);
    expect(body.receivers[0]?.username).toBe("updated_handle");
    expect(body.receivers[0]?.firstName).toBe("Updated");
    expect(body.receivers[0]?.lastName).toBe("Name");
  });

  it("supports admin-only bot menu to list subscribers, remove subscriber (without ban), and change registration password", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
    });
    daemon.repos.upsertReceiver({
      userId: SECOND_ID,
      username: "alice",
      firstName: "Alice",
    });

    const pushMsg = async (
      updateId: number,
      userId: number,
      text: string,
      username?: string
    ): Promise<void> => {
      mockServer.pushUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: 1_700_000_000,
          chat: { id: userId, type: "private" },
          from: {
            id: userId,
            is_bot: false,
            first_name: userId === OWNER_ID ? "Owner" : "User",
            ...(username === undefined ? {} : { username }),
          },
          text,
        },
      });
      await waitForCondition(
        () => (daemon.repos.getLastUpdateId() ?? 0) >= updateId
      );
    };

    const pushCb = async (
      updateId: number,
      userId: number,
      data: string,
      username?: string
    ): Promise<void> => {
      mockServer.pushUpdate({
        update_id: updateId,
        callback_query: {
          id: `cb_${String(updateId)}`,
          from: {
            id: userId,
            is_bot: false,
            first_name: userId === OWNER_ID ? "Owner" : "User",
            ...(username === undefined ? {} : { username }),
          },
          data,
          message: {
            message_id: 600,
            date: 1_700_000_000,
            chat: { id: userId, type: "private" },
          },
        },
      });
      await waitForCondition(
        () => (daemon.repos.getLastUpdateId() ?? 0) >= updateId
      );
    };

    // 1. Admin gets admin reply keyboard; regular subscriber gets only Mute, Unmute, and Leave
    await pushMsg(9601, OWNER_ID, "/menu");
    await waitForCondition(
      () =>
        mockServer.calls.some((c) => {
          if (c.method !== "sendMessage" || c.body?.chat_id !== OWNER_ID) {
            return false;
          }
          const markup = c.body?.reply_markup;
          if (!isPlainRecord(markup) || !Array.isArray(markup.keyboard)) {
            return false;
          }
          const serialized = JSON.stringify(markup.keyboard);
          return (
            serialized.includes("🔕 كتم") &&
            serialized.includes("🔔 إلغاء الكتم") &&
            serialized.includes("📊 الحالة") &&
            serialized.includes("👥 المشتركين") &&
            serialized.includes("🔑 الباسورد") &&
            serialized.includes("🚪 خروج") &&
            !serialized.includes("Pending") &&
            !serialized.includes("History")
          );
        }),
      3000,
      "step 1a admin keyboard"
    );

    await pushMsg(9602, SECOND_ID, "/menu", "alice");
    await waitForCondition(
      () =>
        mockServer.calls.some((c) => {
          if (c.method !== "sendMessage" || c.body?.chat_id !== SECOND_ID) {
            return false;
          }
          const markup = c.body?.reply_markup;
          if (!isPlainRecord(markup) || !Array.isArray(markup.keyboard)) {
            return false;
          }
          const serialized = JSON.stringify(markup.keyboard);
          return (
            serialized.includes("🔕 كتم") &&
            serialized.includes("🔔 إلغاء الكتم") &&
            serialized.includes("🚪 خروج") &&
            !serialized.includes("📊 الحالة") &&
            !serialized.includes("👥 المشتركين") &&
            !serialized.includes("🔑 الباسورد") &&
            !serialized.includes("Pending") &&
            !serialized.includes("History")
          );
        }),
      3000,
      "step 1b non-admin keyboard"
    );

    // 2. Non-admin is blocked from admin commands, Status (button/slash/callback), and admin callbacks
    await pushMsg(9603, SECOND_ID, "/subscribers", "alice");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === SECOND_ID &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("الأمر ده للأدمن بس.")
        ),
      3000,
      "step 2 non-admin blocked"
    );
    await pushMsg(9604, SECOND_ID, "📊 الحالة", "alice");
    await pushMsg(9605, SECOND_ID, "/status", "alice");
    await pushMsg(9606, SECOND_ID, "/ping", "alice");
    await waitForCondition(
      () =>
        mockServer.calls.filter(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === SECOND_ID &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("الأمر ده للأدمن بس.")
        ).length >= 4,
      3000,
      "step 2b non-admin blocked from status button, /status, and /ping"
    );
    await pushCb(9607, SECOND_ID, "pgcmd:status", "alice");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "answerCallbackQuery" &&
            c.body?.callback_query_id === "cb_9607" &&
            c.body?.text === "للأدمن بس."
        ),
      3000,
      "step 2c non-admin blocked from pgcmd:status callback"
    );
    expect(
      mockServer.calls.some(
        (c) =>
          (c.method === "sendMessage" || c.method === "editMessageText") &&
          c.body?.chat_id === SECOND_ID &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("البوت شغال!")
      )
    ).toBe(false);

    await pushCb(
      9608,
      SECOND_ID,
      `pgcmd:rmsub_yes:${String(OWNER_ID)}`,
      "alice"
    );
    expect(daemon.repos.isReceiverRegistered(OWNER_ID)).toBe(true);

    // 3. Admin lists subscribers via menu button
    await pushMsg(9609, OWNER_ID, "👥 المشتركين");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === OWNER_ID &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("المشتركين (2)") &&
            c.body.text.includes("@alice")
        ),
      3000,
      "step 3 subscribers list"
    );

    // 4. Admin removes subscriber via inline confirm (not ban)
    await pushCb(9610, OWNER_ID, `pgcmd:rmsub:${String(SECOND_ID)}`);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تمسح المشترك ده؟")
        ),
      3000,
      "step 4a confirm remove"
    );
    await pushCb(9611, OWNER_ID, `pgcmd:rmsub_yes:${String(SECOND_ID)}`);
    await waitForCondition(
      () => !daemon.repos.isReceiverRegistered(SECOND_ID),
      3000,
      "step 4b removed"
    );

    // 5. Removed subscriber is NOT banned and can re-register with current password
    await pushMsg(9612, SECOND_ID, `/start ${REG_PASSWORD}`, "alice");
    await waitForCondition(
      () => daemon.repos.isReceiverRegistered(SECOND_ID),
      3000,
      "step 5 re-registered"
    );

    // 6. Admin changes password interactively via button; message is deleted and not stored
    await pushMsg(9613, OWNER_ID, "🔑 الباسورد");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === OWNER_ID &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تغيير باسورد التسجيل")
        ),
      3000,
      "step 6a password prompt"
    );
    const newPass = "brand-new-secret-999";
    await pushMsg(9614, OWNER_ID, newPass);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "deleteMessage" &&
            c.body?.chat_id === OWNER_ID &&
            c.body?.message_id === 9614
        ),
      3000,
      "step 6b password deleted"
    );
    // Plaintext password must not be stored in messages table
    const storedMsgs = daemon.repos.listMessages({
      chatId: OWNER_ID,
      limit: 20,
    });
    expect(storedMsgs.some((m) => m.text?.includes(newPass) === true)).toBe(
      false
    );

    // 7. Old password fails for new user; new password succeeds immediately
    const thirdId = 42_099;
    await pushMsg(9615, thirdId, `/start ${REG_PASSWORD}`, "bob");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === thirdId &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("الباسورد غلط")
        ),
      3000,
      "step 7a old password rejected"
    );
    expect(daemon.repos.isReceiverRegistered(thirdId)).toBe(false);

    await pushMsg(9616, thirdId, `/start ${newPass}`, "bob");
    await waitForCondition(
      () => daemon.repos.isReceiverRegistered(thirdId),
      3000,
      "step 7b new password accepted"
    );

    // 8. Admin can also remove subscriber via /remove @username
    await pushMsg(9617, OWNER_ID, "/remove @bob");
    await waitForCondition(
      () => !daemon.repos.isReceiverRegistered(thirdId),
      3000,
      "step 8 removed via /remove"
    );
  });

  it("handles /-prefixed passwords, /cancel, swipe-replies to pending prompts, and password-entry TTL", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
      passwordEntryTtlMs: 120,
    });

    const pushMsg = (
      id: number,
      userId: number,
      text: string,
      opts?: { readonly replyToMessageId?: number | undefined }
    ): void => {
      mockServer.pushUpdate({
        update_id: id,
        message: {
          message_id: id,
          date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: "private" },
          from: {
            id: userId,
            is_bot: false,
            first_name: "Owner",
            username: "owner",
          },
          text,
          ...(opts?.replyToMessageId === undefined
            ? {}
            : {
                reply_to_message: {
                  message_id: opts.replyToMessageId,
                  date: Math.floor(Date.now() / 1000),
                  chat: { id: userId, type: "private" },
                },
              }),
        },
      });
    };

    // 1. Enter password mode, then cancel with /cancel
    pushMsg(9701, OWNER_ID, "/password");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تغيير باسورد التسجيل")
        ),
      3000,
      "password prompt 1"
    );
    pushMsg(9702, OWNER_ID, "/cancel");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تم إلغاء تغيير الباسورد.")
        ),
      3000,
      "password change cancelled"
    );

    // 2. Enter password mode and send a /-prefixed non-command password (/Secret123)
    pushMsg(9703, OWNER_ID, "/password");
    await waitForCondition(
      () =>
        mockServer.calls.filter(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تغيير باسورد التسجيل")
        ).length >= 2,
      3000,
      "password prompt 2"
    );
    pushMsg(9704, OWNER_ID, "/Secret123");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "deleteMessage" &&
            c.body?.chat_id === OWNER_ID &&
            c.body?.message_id === 9704
        ),
      3000,
      "slash password deleted"
    );
    expect(
      mockServer.calls.some(
        (c) =>
          c.method === "sendMessage" &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("مش معروف")
      )
    ).toBe(false);

    // New user can register with /Secret123
    const slashUser = 42_111;
    pushMsg(9705, slashUser, "/start /Secret123");
    await waitForCondition(
      () => daemon.repos.isReceiverRegistered(slashUser),
      3000,
      "slash password accepted"
    );

    // 3. Explicit swipe-reply to a pending prompt must NOT be hijacked as a password
    const promptRes = await postJson(daemon, "/v1/prompts", {
      to: OWNER_ID,
      text: "Approve release?",
      ttlMs: 60_000,
    });
    const createdPrompt = await readJson(promptRes, CreatePromptResponseSchema);

    pushMsg(9706, OWNER_ID, "/password");
    await waitForCondition(
      () =>
        mockServer.calls.filter(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تغيير باسورد التسجيل")
        ).length >= 3,
      3000,
      "password prompt 3"
    );
    pushMsg(9707, OWNER_ID, "Approved!", {
      replyToMessageId: createdPrompt.telegramMessageId,
    });
    await waitForCondition(
      () =>
        daemon.repos.getPromptById(createdPrompt.promptId)?.status ===
        "answered",
      3000,
      "prompt answered via swipe-reply"
    );
    expect(
      mockServer.calls.some(
        (c) =>
          c.method === "deleteMessage" &&
          c.body?.chat_id === OWNER_ID &&
          c.body?.message_id === 9707
      )
    ).toBe(false);

    // 4. After TTL expires (120ms), a plain message is NOT treated as a password
    await abortableSleep(180);
    pushMsg(9708, OWNER_ID, "just a normal message after ttl");
    await waitForCondition(
      () =>
        daemon.repos
          .listMessages({ chatId: OWNER_ID, limit: 10 })
          .some((m) => m.text === "just a normal message after ttl"),
      3000,
      "message recorded normally after password TTL expiry"
    );
    expect(
      mockServer.calls.some(
        (c) =>
          c.method === "deleteMessage" &&
          c.body?.chat_id === OWNER_ID &&
          c.body?.message_id === 9708
      )
    ).toBe(false);
  });

  it("persists in-bot password across same-config restart but honors changed PULSEGRAM_REGISTER_PASSWORD", async () => {
    const first = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
      registrationPassword: "initial-env-pass",
    });

    mockServer.pushUpdate({
      update_id: 9801,
      message: {
        message_id: 9801,
        date: Math.floor(Date.now() / 1000),
        chat: { id: OWNER_ID, type: "private" },
        from: {
          id: OWNER_ID,
          is_bot: false,
          first_name: "Owner",
          username: "owner",
        },
        text: "/password inbot-pass-2",
      },
    });
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تم تغيير باسورد التسجيل بنجاح")
        ),
      3000,
      "in-bot password updated"
    );

    const savedDataDir = first.dataDir;
    await first.daemon.close();
    activeDaemons.pop();

    // Restart with the SAME startup password -> in-bot password must still be active
    const second = await startTestDaemon(savedDataDir, {
      adminUserId: OWNER_ID,
      registrationPassword: "initial-env-pass",
      seedOwner: false,
    });
    const userA = 42_201;
    mockServer.pushUpdate({
      update_id: 9802,
      message: {
        message_id: 9802,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userA, type: "private" },
        from: { id: userA, is_bot: false, first_name: "UserA" },
        text: "/start inbot-pass-2",
      },
    });
    await waitForCondition(
      () => second.daemon.repos.isReceiverRegistered(userA),
      3000,
      "in-bot password persists across same-config restart"
    );

    await second.daemon.close();
    activeDaemons.pop();

    // Restart with a CHANGED startup password -> new env password must override bot_state
    const third = await startTestDaemon(savedDataDir, {
      adminUserId: OWNER_ID,
      registrationPassword: "rotated-env-pass-3",
      seedOwner: false,
    });
    const userB = 42_202;
    mockServer.pushUpdate({
      update_id: 9803,
      message: {
        message_id: 9803,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userB, type: "private" },
        from: { id: userB, is_bot: false, first_name: "UserB" },
        text: "/start inbot-pass-2",
      },
    });
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === userB &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("الباسورد غلط")
        ),
      3000,
      "old in-bot password rejected after env password changed"
    );
    expect(third.daemon.repos.isReceiverRegistered(userB)).toBe(false);

    mockServer.pushUpdate({
      update_id: 9804,
      message: {
        message_id: 9804,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userB, type: "private" },
        from: { id: userB, is_bot: false, first_name: "UserB" },
        text: "/start rotated-env-pass-3",
      },
    });
    await waitForCondition(
      () => third.daemon.repos.isReceiverRegistered(userB),
      3000,
      "changed env password accepted on restart"
    );
  });

  it("closes tracked password prompt on completion, /cancel, command interrupt, and guards stale pwd_cancel callbacks", async () => {
    const { daemon } = await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
      passwordEntryTtlMs: 30_000,
    });

    const pushMsg = (updateId: number, userId: number, text: string): void => {
      mockServer.pushUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: userId, type: "private" },
          from: {
            id: userId,
            is_bot: false,
            first_name: userId === OWNER_ID ? "Owner" : "User",
          },
          text,
        },
      });
    };

    const pushPwdCancelCb = (updateId: number, messageId: number): void => {
      mockServer.pushUpdate({
        update_id: updateId,
        callback_query: {
          id: `cb_${String(updateId)}`,
          from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
          data: "pgcmd:pwd_cancel",
          message: {
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: OWNER_ID, type: "private" },
          },
        },
      });
    };

    const getSendLikeCalls = () =>
      mockServer.calls.filter(
        (c) =>
          c.method === "sendMessage" ||
          c.method === "sendPhoto" ||
          c.method === "sendDocument"
      );

    const openPasswordPrompt = async (
      updateId: number,
      text: string
    ): Promise<number> => {
      const beforeCount = getSendLikeCalls().filter(
        (c) =>
          typeof c.body?.text === "string" &&
          c.body.text.includes("تغيير باسورد التسجيل")
      ).length;
      pushMsg(updateId, OWNER_ID, text);
      await waitForCondition(
        () =>
          getSendLikeCalls().filter(
            (c) =>
              typeof c.body?.text === "string" &&
              c.body.text.includes("تغيير باسورد التسجيل")
          ).length > beforeCount,
        3000,
        `password prompt ${String(updateId)}`
      );
      const sendCalls = getSendLikeCalls();
      let seen = 0;
      for (let i = 0; i < sendCalls.length; i += 1) {
        const call = sendCalls[i];
        if (
          typeof call?.body?.text === "string" &&
          call.body.text.includes("تغيير باسورد التسجيل")
        ) {
          seen += 1;
          if (seen === beforeCount + 1) {
            return 100 + i;
          }
        }
      }
      throw new Error("Could not locate sent password prompt message ID");
    };

    // 1. Active pwd_cancel clears state, answers "Cancelled", and edits prompt with empty keyboard
    const prompt1Id = await openPasswordPrompt(9901, "🔑 Password");
    pushPwdCancelCb(9902, prompt1Id);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            c.body?.message_id === prompt1Id &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تم إلغاء تغيير الباسورد.")
        ),
      3000,
      "active pwd_cancel edit"
    );

    const activeCancelAnswer = mockServer.calls.find(
      (c) =>
        c.method === "answerCallbackQuery" &&
        c.body?.callback_query_id === "cb_9902"
    );
    expect(activeCancelAnswer?.body?.text).toBe("تم الإلغاء");

    const activeCancelEdit = mockServer.calls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.body?.message_id === prompt1Id &&
        typeof c.body?.text === "string" &&
        c.body.text.includes("تم إلغاء تغيير الباسورد.")
    );
    expect(activeCancelEdit?.body?.reply_markup).toEqual({
      inline_keyboard: [],
    });

    // 2. Opening a second prompt closes the first; stale pwd_cancel on superseded prompt is guarded
    const prompt2Id = await openPasswordPrompt(9903, "🔑 Password");
    const prompt3Id = await openPasswordPrompt(9904, "🔑 Password");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            c.body?.message_id === prompt2Id &&
            isPlainRecord(c.body?.reply_markup) &&
            Array.isArray(c.body.reply_markup.inline_keyboard) &&
            c.body.reply_markup.inline_keyboard.length === 0
        ),
      3000,
      "superseded prompt2 closed"
    );

    // Tapping stale Cancel on superseded prompt2Id while prompt3Id is active must NOT cancel prompt3Id
    pushPwdCancelCb(9905, prompt2Id);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageReplyMarkup" &&
            c.body?.message_id === prompt2Id
        ),
      3000,
      "stale superseded pwd_cancel stripped"
    );
    const supersededAnswer = mockServer.calls.find(
      (c) =>
        c.method === "answerCallbackQuery" &&
        c.body?.callback_query_id === "cb_9905"
    );
    expect(supersededAnswer?.body?.text).toBe("الطلب ده اتقفل خلاص.");

    // Complete password change against active prompt3Id
    const rotatedPass = "fresh-secret-2026";
    pushMsg(9906, OWNER_ID, rotatedPass);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            c.body?.message_id === prompt3Id &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تم تحديث الباسورد.")
        ),
      3000,
      "completed password prompt edit"
    );
    expect(
      mockServer.calls.some(
        (c) =>
          c.method === "deleteMessage" &&
          c.body?.chat_id === OWNER_ID &&
          c.body?.message_id === 9906
      )
    ).toBe(true);
    const completedEdit = mockServer.calls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.body?.message_id === prompt3Id &&
        typeof c.body?.text === "string" &&
        c.body.text.includes("تم تحديث الباسورد.")
    );
    expect(completedEdit?.body?.reply_markup).toEqual({
      inline_keyboard: [],
    });

    // Stale pwd_cancel on completed prompt3Id must NOT overwrite text to "تم إلغاء تغيير الباسورد."
    const editsBeforeStaleCancel = mockServer.calls.filter(
      (c) => c.method === "editMessageText" && c.body?.message_id === prompt3Id
    ).length;
    pushPwdCancelCb(9907, prompt3Id);
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageReplyMarkup" &&
            c.body?.message_id === prompt3Id
        ),
      3000,
      "stale completed pwd_cancel stripped"
    );
    const staleAfterSaveAnswer = mockServer.calls.find(
      (c) =>
        c.method === "answerCallbackQuery" &&
        c.body?.callback_query_id === "cb_9907"
    );
    expect(staleAfterSaveAnswer?.body?.text).toBe("الطلب ده اتقفل خلاص.");
    expect(
      mockServer.calls.filter(
        (c) =>
          c.method === "editMessageText" && c.body?.message_id === prompt3Id
      ).length
    ).toBe(editsBeforeStaleCancel);

    // New password remains active
    const regUser = 42_301;
    pushMsg(9908, regUser, `/start ${rotatedPass}`);
    await waitForCondition(
      () => daemon.repos.isReceiverRegistered(regUser),
      3000,
      "new password active after stale cancel"
    );

    // 3. Interrupting with another owner command (/status) closes the tracked prompt
    const prompt4Id = await openPasswordPrompt(9909, "/password");
    pushMsg(9910, OWNER_ID, "/status");
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            c.body?.message_id === prompt4Id &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("تم إلغاء تغيير الباسورد.")
        ),
      3000,
      "interrupted password prompt closed"
    );
    const interruptEdit = mockServer.calls.find(
      (c) =>
        c.method === "editMessageText" &&
        c.body?.message_id === prompt4Id &&
        typeof c.body?.text === "string" &&
        c.body.text.includes("تم إلغاء تغيير الباسورد.")
    );
    expect(interruptEdit?.body?.reply_markup).toEqual({
      inline_keyboard: [],
    });
  });

  it("guards expired password prompt pwd_cancel callback and strips stale button", async () => {
    await startTestDaemon(undefined, {
      adminUserId: OWNER_ID,
      passwordEntryTtlMs: 120,
    });

    const countSentMessages = (): number =>
      mockServer.calls.filter(
        (c) =>
          c.method === "sendMessage" ||
          c.method === "sendPhoto" ||
          c.method === "sendDocument"
      ).length;

    const before = countSentMessages();
    const promptId = 100 + before;
    mockServer.pushUpdate({
      update_id: 9951,
      message: {
        message_id: 9951,
        date: Math.floor(Date.now() / 1000),
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "/password",
      },
    });
    await waitForCondition(
      () => countSentMessages() > before,
      3000,
      "expired test password prompt sent"
    );

    await abortableSleep(180);

    mockServer.pushUpdate({
      update_id: 9952,
      callback_query: {
        id: "cb_9952",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: "pgcmd:pwd_cancel",
        message: {
          message_id: promptId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });
    await waitForCondition(
      () =>
        mockServer.calls.some(
          (c) =>
            c.method === "editMessageReplyMarkup" &&
            c.body?.message_id === promptId
        ),
      3000,
      "expired pwd_cancel stripped"
    );

    const expiredAnswer = mockServer.calls.find(
      (c) =>
        c.method === "answerCallbackQuery" &&
        c.body?.callback_query_id === "cb_9952"
    );
    expect(expiredAnswer?.body?.text).toBe("الطلب ده اتقفل خلاص.");
    expect(
      mockServer.calls.some(
        (c) =>
          c.method === "editMessageText" &&
          c.body?.message_id === promptId &&
          typeof c.body?.text === "string" &&
          c.body.text.includes("تم إلغاء تغيير الباسورد.")
      )
    ).toBe(false);
  });
});
