import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { formatReceiversHuman } from "../../src/cli/output.js";
import { resolveConfig } from "../../src/core/config.js";
import { PulsegramError } from "../../src/core/errors.js";
import { createLogger } from "../../src/core/logger.js";
import type { MessageRecord } from "../../src/core/types.js";
import { openPulsegramDatabase } from "../../src/db/database.js";
import { createRepositories } from "../../src/db/repositories.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { createClient } from "../../src/sdk/client.js";
import {
  ask,
  configureDefaultClient,
  resetDefaultClient,
  send,
} from "../../src/sdk/helpers.js";
import type { PulsegramClient } from "../../src/sdk/types.js";
import { abortableSleep } from "../../src/telegram/retry.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const OWNER_ID = 55_000;
const SECOND_ID = 55_001;
let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 10_000;

const allocUpdateId = (): number => {
  nextUpdateId += 1;
  return nextUpdateId;
};

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<void> => {
    if (predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await abortableSleep(20);
    await check();
  };
  await check();
};

const setupHubAndClient = async (): Promise<{
  readonly daemon: HubDaemon;
  readonly client: PulsegramClient;
  readonly dataDir: string;
}> => {
  const ws = createTempWorkspace("pulsegram-sdk-");
  workspaces.push(ws);

  const daemonConfig = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: "sdk-password",
    hubHost: "127.0.0.1",
    dataDir: ws.dir,
    apiBaseUrl: mockServer.baseUrl,
    env: {},
  });

  const daemon = await startHubDaemon({
    config: daemonConfig,
    listenPort: 0,
    logger: createLogger({ level: "silent" }),
    pollTimeoutSeconds: 1,
    sweeperIntervalMs: 40,
    sseHeartbeatMs: 5000,
  });
  daemon.repos.upsertReceiver({
    userId: OWNER_ID,
    username: "alice",
    firstName: "Alice",
  });
  daemon.repos.upsertReceiver({
    userId: SECOND_ID,
    username: "bob",
    firstName: "Bob",
  });
  activeDaemons.push(daemon);

  const client = createClient({
    botToken: mockServer.botToken,
    hubUrl: daemon.hubUrl,
    dataDir: ws.dir,
    apiBaseUrl: mockServer.baseUrl,
    autoSpawnDaemon: false,
    defaultSource: "sdk-test",
    logger: createLogger({ level: "silent" }),
    env: {},
  });

  return { daemon, client, dataDir: ws.dir };
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer({ mockPollCapMs: 120 });
});

afterEach(async () => {
  resetDefaultClient();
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

describe("Pulsegram SDK integration", () => {
  it("supports notify() formatting, dedupe suppression, broadcast(), and MessageHandle.edit()/delete()", async () => {
    const { client } = await setupHubAndClient();

    const h1 = await client.notify({
      to: "@alice",
      text: "Disk usage exceeded 90%",
      level: "warn",
      title: "Storage Alert",
      fields: { Host: "prod-1", Free: "4.2 GB" },
      dedupeKey: "disk-prod-1",
      cooldownMs: 60_000,
    });
    expect(h1.chatId).toBe(OWNER_ID);
    expect(h1.deliveredVia).toBe("hub");
    expect(h1.suppressed).toBe(false);
    expect(h1.telegramMessageId).toBeGreaterThan(0);

    const h2 = await client.notify({
      to: OWNER_ID,
      text: "Disk usage exceeded 90%",
      level: "warn",
      dedupeKey: "disk-prod-1",
      cooldownMs: 60_000,
    });
    expect(h2.suppressed).toBe(true);
    expect(h2.suppressedCount).toBe(1);
    expect(h2.telegramMessageId).toBeNull();
    await expect(h2.edit("nope")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });

    // Unregistered receiver rejected with AUTH_ERROR
    await expect(client.send("blocked", { to: 999_999 })).rejects.toMatchObject(
      { code: "AUTH_ERROR" }
    );

    // Broadcast to all registered receivers
    const bcast = await client.broadcast("Maintenance window", { all: true });
    expect(bcast.total).toBe(2);
    expect(bcast.deliveredCount).toBe(2);
    expect(bcast.deliveredVia).toBe("hub");

    await h1.edit("Disk usage recovered to 62%");
    expect(mockServer.calls.some((c) => c.method === "editMessageText")).toBe(
      true
    );

    await h1.delete();
    expect(mockServer.calls.some((c) => c.method === "deleteMessage")).toBe(
      true
    );
  });

  it("resolves ask() with normalized string and object buttons on callback tap", async () => {
    const { daemon, client } = await setupHubAndClient();

    const askPromise = client.ask("Deploy v2.1 to production?", {
      to: OWNER_ID,
      buttons: ["Yes", { label: "Rollback", value: "rollback" }],
      timeoutMs: 5000,
    });

    await waitForCondition(
      () => daemon.repos.listPrompts({ status: "pending" }).length === 1
    );
    const [pending] = daemon.repos.listPrompts({ status: "pending" });
    expect(pending).toBeDefined();
    expect(pending?.options).toEqual([
      { label: "Yes", value: "Yes" },
      { label: "Rollback", value: "rollback" },
    ]);

    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      callback_query: {
        id: "cb_sdk_1",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: `pg:${pending?.shortId ?? ""}:1`,
        message: {
          message_id: pending?.telegramMessageId ?? 0,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
      },
    });

    const result = await askPromise;
    expect(result.status).toBe("answered");
    expect(result.matched).toBe(true);
    expect(result.text).toBe("Rollback");
    expect(result.value).toBe("rollback");
    expect(result.source).toBe("button");
  });

  it("handles ask() matchers with onMismatch='resolve' (default) and onMismatch='reprompt'", async () => {
    const { daemon, client } = await setupHubAndClient();

    // 1. Matching predicate
    const pMatch = client.ask("Enter port number", {
      to: OWNER_ID,
      match: (text) => Number(text.trim()) === 8080,
      timeoutMs: 4000,
    });
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 201,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "8080",
      },
    });
    const rMatch = await pMatch;
    expect(rMatch.status).toBe("answered");
    expect(rMatch.matched).toBe(true);

    // 2. Non-matching with default onMismatch="resolve" -> returns immediately with matched: false
    const pResolve = client.ask("Type confirm", {
      to: OWNER_ID,
      match: "confirm",
      timeoutMs: 4000,
    });
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 202,
        date: 1_700_000_001,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "cancel",
      },
    });
    const rResolve = await pResolve;
    expect(rResolve.status).toBe("answered");
    expect(rResolve.matched).toBe(false);
    expect(rResolve.text).toBe("cancel");

    // 3. Non-matching with onMismatch="reprompt" -> sends follow-up prompt and succeeds on 2nd reply
    const pReprompt = client.ask("Reply with 4 digits", {
      to: OWNER_ID,
      match: /^\d{4}$/u,
      onMismatch: "reprompt",
      maxReprompts: 2,
      repromptMessage: "Invalid PIN format.",
      timeoutMs: 5000,
    });
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    const firstPromptId = daemon.repos.listPrompts({ status: "pending" })[0]
      ?.id;

    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 203,
        date: 1_700_000_002,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "abc",
      },
    });

    await waitForCondition(() => {
      const pending = daemon.repos.listPrompts({ status: "pending" });
      return pending.length === 1 && pending[0]?.id !== firstPromptId;
    });

    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 204,
        date: 1_700_000_003,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "4321",
      },
    });

    const rReprompt = await pReprompt;
    expect(rReprompt.status).toBe("answered");
    expect(rReprompt.matched).toBe(true);
    expect(rReprompt.text).toBe("4321");
  });

  it("handles ask() timeout and AbortSignal cancellation cleanly", async () => {
    const { daemon, client } = await setupHubAndClient();

    const timedOut = await client.ask("Will time out", {
      to: OWNER_ID,
      timeoutMs: 120,
    });
    expect(timedOut.status).toBe("timed_out");
    expect(timedOut.matched).toBe(false);

    const ac = new AbortController();
    const abortedPromise = client.ask("Will abort", {
      to: OWNER_ID,
      timeoutMs: 5000,
      signal: ac.signal,
    });
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    ac.abort();

    const aborted = await abortedPromise;
    expect(aborted.status).toBe("cancelled");
    expect(aborted.matched).toBe(false);
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 0);
  });

  it("supports deferred send() + handle.waitForReply() for live and already-arrived replies", async () => {
    const { client } = await setupHubAndClient();

    const handle = await client.send("Worker queue stalled", { to: OWNER_ID });
    expect(handle.telegramMessageId).toBeGreaterThan(0);

    // Live reply arriving 80ms after wait starts
    const livePromise = handle.waitForReply({
      match: /restart/iu,
      timeoutMs: 3000,
    });

    setTimeout(() => {
      mockServer.pushUpdate({
        update_id: allocUpdateId(),
        message: {
          message_id: 301,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
          from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
          text: "please restart now",
          reply_to_message: {
            message_id: handle.telegramMessageId ?? 0,
            date: 1_700_000_000,
            chat: { id: OWNER_ID, type: "private" },
          },
        },
      });
    }, 80);

    const liveResult = await livePromise;
    expect(liveResult.status).toBe("answered");
    expect(liveResult.matched).toBe(true);
    expect(liveResult.text).toBe("please restart now");

    // Subsequent call resolves immediately from SQLite
    const cachedResult = await handle.waitForReply({
      match: /restart/iu,
      timeoutMs: 500,
    });
    expect(cachedResult.status).toBe("answered");
    expect(cachedResult.matched).toBe(true);
    expect(cachedResult.text).toBe("please restart now");
  });

  it("supports sendFile() via local filePath and Buffer, plus downloadFile()", async () => {
    const { client, dataDir } = await setupHubAndClient();

    const diskPath = path.join(dataDir, "report.txt");
    writeFileSync(diskPath, "disk report", "utf-8");

    const diskHandle = await client.sendFile(diskPath, {
      to: OWNER_ID,
      caption: "Disk report",
    });
    expect(diskHandle.deliveredVia).toBe("hub");
    expect(diskHandle.telegramMessageId).toBeGreaterThan(0);

    const bufHandle = await client.sendFile(
      {
        buffer: Buffer.from("memory bytes", "utf-8"),
        filename: "mem.txt",
        mimeType: "text/plain",
      },
      { to: OWNER_ID, caption: "Buffer report" }
    );
    expect(bufHandle.deliveredVia).toBe("hub");
    expect(
      mockServer.calls.filter((c) => c.method === "sendDocument")
    ).toHaveLength(2);

    mockServer.registerFile("sdk_file_1", "uploads/hello.txt", "hello sdk");
    const downloaded = await client.downloadFile("sdk_file_1");
    expect(downloaded.filePath).toBe("uploads/hello.txt");
    expect(downloaded.data.toString("utf-8")).toBe("hello sdk");
  });

  it("enforces registered-only check in direct fallback mode while blocking reply methods", async () => {
    const ws = createTempWorkspace("pulsegram-direct-");
    workspaces.push(ws);

    // Seed local SQLite with OWNER_ID only
    const db = openPulsegramDatabase(ws.dir);
    createRepositories(db).upsertReceiver({
      userId: OWNER_ID,
      username: "alice",
      firstName: "Alice",
    });
    db.close();

    const client = createClient({
      botToken: mockServer.botToken,
      hubUrl: "http://127.0.0.1:1",
      dataDir: ws.dir,
      apiBaseUrl: mockServer.baseUrl,
      mode: "auto",
      autoSpawnDaemon: false,
      fallbackToDirect: true,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    // Unregistered ID MUST be rejected even in direct fallback
    await expect(
      client.send("Should fail", { to: 999_999 })
    ).rejects.toMatchObject({ code: "AUTH_ERROR" });

    const nHandle = await client.notify({
      to: OWNER_ID,
      text: "Fallback alert",
      level: "error",
      title: "Hub Down",
    });
    expect(nHandle.deliveredVia).toBe("direct");
    expect(nHandle.telegramMessageId).toBeGreaterThan(0);

    const sHandle = await client.send("Plain direct send", { to: "@alice" });
    expect(sHandle.deliveredVia).toBe("direct");

    const fHandle = await client.sendFile(
      {
        buffer: Buffer.from("direct file", "utf-8"),
        filename: "direct.txt",
      },
      { to: OWNER_ID }
    );
    expect(fHandle.deliveredVia).toBe("direct");

    await sHandle.edit("Edited direct");
    await sHandle.delete();

    await expect(
      client.ask("Cannot poll directly", { to: OWNER_ID })
    ).rejects.toThrow(PulsegramError);
    await expect(
      client.ask("Cannot poll directly", { to: OWNER_ID })
    ).rejects.toMatchObject({
      code: "HUB_UNAVAILABLE",
    });
    await expect(
      client.waitForReply(sHandle.telegramMessageId ?? 1, { to: OWNER_ID })
    ).rejects.toMatchObject({
      code: "HUB_UNAVAILABLE",
    });

    // Ensure direct fallback NEVER called getUpdates
    expect(mockServer.calls.some((c) => c.method === "getUpdates")).toBe(false);
  });

  it("receives live SSE events via subscribe() and tears down cleanly on abort", async () => {
    const { client } = await setupHubAndClient();

    const received: MessageRecord[] = [];
    const ac = new AbortController();
    const unsubscribe = client.subscribe(
      {
        onMessageReceived: (msg) => {
          received.push(msg);
        },
      },
      ac.signal
    );

    // Allow SSE connection to open
    await abortableSleep(60);

    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 401,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "hello sse sdk",
      },
    });

    await waitForCondition(() => received.length >= 1);
    expect(received[0]?.text).toBe("hello sse sdk");

    unsubscribe();
    ac.abort();
  });

  it("supports top-level convenience helpers and listReceivers/removeReceiver", async () => {
    const { daemon, client, dataDir } = await setupHubAndClient();

    configureDefaultClient({
      botToken: mockServer.botToken,
      hubUrl: daemon.hubUrl,
      dataDir,
      apiBaseUrl: mockServer.baseUrl,
      autoSpawnDaemon: false,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    const sent = await send("Top-level helper message", { to: OWNER_ID });
    expect(sent.deliveredVia).toBe("hub");
    expect(sent.telegramMessageId).toBeGreaterThan(0);

    const askPromise = ask("Top-level ask?", { to: OWNER_ID, timeoutMs: 3000 });
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 501,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "yes!",
      },
    });

    const result = await askPromise;
    expect(result.status).toBe("answered");
    expect(result.text).toBe("yes!");

    const receivers = await client.listReceivers();
    expect(receivers).toHaveLength(2);

    const removed = await client.removeReceiver("@bob");
    expect(removed.removed).toBe(true);
    expect(removed.receiver.userId).toBe(SECOND_ID);
    expect(await client.listReceivers()).toHaveLength(1);

    resetDefaultClient();
  });

  it("rejects subscribe() synchronously in direct mode and forwards unreachable hub errors to onError", async () => {
    const ws = createTempWorkspace("pulsegram-sdk-sub-");
    workspaces.push(ws);
    const dataDir = path.join(ws.dir, "data");
    const directClient = createClient({
      botToken: mockServer.botToken,
      dataDir,
      apiBaseUrl: mockServer.baseUrl,
      mode: "direct",
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    expect(() => directClient.subscribe({})).toThrow(/hub daemon/iu);

    const hubOnlyClient = createClient({
      botToken: mockServer.botToken,
      hubUrl: "http://127.0.0.1:1",
      dataDir,
      apiBaseUrl: mockServer.baseUrl,
      mode: "hub",
      autoSpawnDaemon: false,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    const errors: Error[] = [];
    const unsub = hubOnlyClient.subscribe({
      onError: (err) => {
        errors.push(err);
      },
    });
    await waitForCondition(() => errors.length >= 1, 3000);
    expect(errors[0]?.message).toMatch(/unreachable/iu);
    unsub();
  });

  it("reports status='cancelled' when waitForReply signal is already aborted", async () => {
    const { client } = await setupHubAndClient();
    const sent = await client.send("Abort wait test", { to: OWNER_ID });
    const ac = new AbortController();
    ac.abort();

    const res = await sent.waitForReply({ timeoutMs: 2000, signal: ac.signal });
    expect(res.status).toBe("cancelled");
  });

  it("allows remote hub clients without botToken and preserves receiver usernames across listReceivers()", async () => {
    const { daemon } = await setupHubAndClient();
    const noHandleId = 55_002;
    daemon.repos.upsertReceiver({
      userId: noHandleId,
      username: null,
      firstName: "NoHandle",
    });

    const emptyWs = createTempWorkspace("pulsegram-remote-client-");
    workspaces.push(emptyWs);

    // Constructing a remote hub client without botToken must not throw
    const remoteExampleClient = createClient({
      mode: "hub",
      fallbackToDirect: false,
      autoSpawnDaemon: false,
      hubUrl: "https://hub.example.com",
      hubSecret: "secret",
      dataDir: emptyWs.dir,
      logger: createLogger({ level: "silent" }),
      env: {},
    });
    expect(remoteExampleClient).toBeDefined();

    // Tokenless hub-mode client talking to the running hub
    const tokenlessClient = createClient({
      mode: "hub",
      fallbackToDirect: false,
      autoSpawnDaemon: false,
      hubUrl: daemon.hubUrl,
      hubSecret: daemon.hubSecret,
      dataDir: emptyWs.dir,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    const status = await tokenlessClient.getStatus();
    expect(status.ok).toBe(true);
    expect(status.receiverCount).toBe(3);

    const receivers = await tokenlessClient.listReceivers();
    expect(receivers).toHaveLength(3);
    expect(receivers.find((r) => r.userId === OWNER_ID)?.username).toBe(
      "alice"
    );
    expect(receivers.find((r) => r.userId === noHandleId)?.username).toBeNull();

    const human = formatReceiversHuman(receivers);
    expect(human).toContain(`${String(OWNER_ID)} @alice (Alice)`);
    expect(human).toContain(`${String(noHandleId)} (no @username) (NoHandle)`);

    const sent = await tokenlessClient.send("Hello from tokenless remote hub", {
      to: "@alice",
    });
    expect(sent.deliveredVia).toBe("hub");
    expect(sent.chatId).toBe(OWNER_ID);
    expect(sent.telegramMessageId).toBeGreaterThan(0);
  });
});
