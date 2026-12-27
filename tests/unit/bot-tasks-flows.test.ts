import { once } from "node:events";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createFlowManager } from "../../src/bot/flows.js";
import { createTaskRegistry } from "../../src/bot/tasks.js";
import { createLogger } from "../../src/core/logger.js";
import type { Logger } from "../../src/core/logger.js";
import { openPulsegramDatabase } from "../../src/db/database.js";
import type { PulsegramDatabase } from "../../src/db/database.js";
import { createRepositories } from "../../src/db/repositories.js";
import { createHubEventBus } from "../../src/hub/events.js";
import { encodeCallbackData } from "../../src/telegram/callback.js";
import { TelegramClient } from "../../src/telegram/client.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
} from "../../src/telegram/types.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 2000,
  deadline = Date.now() + timeoutMs
): Promise<void> => {
  if (predicate()) {
    return;
  }
  if (Date.now() > deadline) {
    throw new Error("Timed out waiting for condition");
  }
  await delay(10);
  await waitFor(predicate, timeoutMs, deadline);
};

describe("createTaskRegistry", () => {
  it("supports cancel-previous, ignore, and parallel concurrency policies", async () => {
    const errors: string[] = [];
    const baseLogger = createLogger({ level: "silent" });
    const logger: Logger = {
      ...baseLogger,
      error: (msg) => {
        errors.push(msg);
      },
    };
    const registry = createTaskRegistry(logger);

    let firstAborted = false;
    const firstGate = new EventTarget();
    const first = registry.launch(100, "cancel-previous", async (signal) => {
      signal.addEventListener("abort", () => {
        firstAborted = true;
      });
      await once(firstGate, "release");
    });
    expect(first.started).toBe(true);
    expect(registry.activeCount(100)).toBe(1);

    // "ignore" skips while active
    const ignored = registry.launch(100, "ignore", async () => {
      await delay(10);
    });
    expect(ignored.started).toBe(false);

    // "cancel-previous" synchronously aborts first task
    let secondFinished = false;
    const second = registry.launch(100, "cancel-previous", async () => {
      await delay(15);
      secondFinished = true;
    });
    expect(second.started).toBe(true);
    expect(firstAborted).toBe(true);

    firstGate.dispatchEvent(new Event("release"));
    await waitFor(() => secondFinished && registry.activeCount(100) === 0);

    // "parallel" runs alongside without being aborted by cancel-previous
    let parallelAborted = false;
    const parallelGate = new EventTarget();
    registry.launch(200, "parallel", async (signal) => {
      signal.addEventListener("abort", () => {
        parallelAborted = true;
      });
      await once(parallelGate, "release");
    });
    registry.launch(200, "cancel-previous", async () => {
      await delay(10);
    });
    expect(parallelAborted).toBe(false);
    expect(registry.activeCount(200)).toBeGreaterThanOrEqual(1);

    expect(registry.cancelChat(200)).toBeGreaterThanOrEqual(1);
    expect(parallelAborted).toBe(true);
    parallelGate.dispatchEvent(new Event("release"));
    await waitFor(() => registry.activeCount() === 0);
    expect(errors).toEqual([]);
  });

  it("isolates unhandled errors and drains active tasks cleanly", async () => {
    const loggedErrors: string[] = [];
    const baseLogger = createLogger({ level: "silent" });
    const logger: Logger = {
      ...baseLogger,
      error: (msg) => {
        loggedErrors.push(msg);
      },
    };
    const registry = createTaskRegistry(logger);

    registry.launch(300, "cancel-previous", async () => {
      await Promise.resolve();
      throw new Error("boom");
    });

    await waitFor(
      () => loggedErrors.length === 1 && registry.activeCount(300) === 0
    );
    expect(loggedErrors[0]).toContain("Unhandled error");

    let drained = false;
    const drainGate = new EventTarget();
    registry.launch(400, "cancel-previous", async (signal) => {
      signal.addEventListener("abort", () => {
        drained = true;
        drainGate.dispatchEvent(new Event("done"));
      });
      await once(drainGate, "done");
    });
    expect(registry.activeCount()).toBe(1);

    await registry.drainAll(500);
    expect(drained).toBe(true);
    expect(registry.activeCount()).toBe(0);
  });
});

describe("createFlowManager", () => {
  let mockServer: MockTelegramServer;
  const workspaces: TempWorkspace[] = [];
  const dbs: PulsegramDatabase[] = [];

  beforeAll(async () => {
    mockServer = await createMockTelegramServer();
  });

  afterEach(() => {
    mockServer.reset();
    for (const db of dbs.splice(0)) {
      db.close();
    }
    for (const ws of workspaces.splice(0)) {
      ws.cleanup();
    }
  });

  afterAll(async () => {
    await mockServer.close();
  });

  const setupFlows = () => {
    const ws = createTempWorkspace("pulsegram-flows-");
    workspaces.push(ws);
    const db = openPulsegramDatabase(path.join(ws.dir, "hub.sqlite"));
    dbs.push(db);
    const repos = createRepositories(db);
    const events = createHubEventBus();
    const telegram = new TelegramClient({
      botToken: mockServer.botToken,
      apiBaseUrl: mockServer.baseUrl,
    });
    const closedFooters: string[] = [];
    const flows = createFlowManager({
      repos,
      telegram,
      events,
      logger: createLogger({ level: "silent" }),
      markPromptClosedOnTelegram: async (_prompt, footer) => {
        await Promise.resolve();
        closedFooters.push(footer);
      },
    });
    return { repos, events, telegram, flows, closedFooters };
  };

  it("resolves text answers, inline button callbacks, and validation reprompts", async () => {
    const { flows, repos } = setupFlows();
    const chatId = 55_001;

    // 1. Validation reprompt then valid text answer
    const askPromise = flows.ask(chatId, "Enter your age:", {
      validate: (res) => {
        const n = Number(res.text);
        return Number.isInteger(n) && n >= 18 ? true : "Must be 18 or older.";
      },
      maxReprompts: 2,
      timeoutMs: 5000,
    });

    await waitFor(() => flows.hasActiveWaiter(chatId));

    const badMsg: TelegramMessage = {
      message_id: 10,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private" },
      text: "12",
    };
    expect(await flows.tryHandleMessage(badMsg, "12")).toBe(true);

    // Wait for reprompt to be sent
    await waitFor(
      () =>
        mockServer.calls.filter((c) => c.method === "sendMessage").length >= 2
    );
    const repromptCall = mockServer.calls.findLast(
      (c) => c.method === "sendMessage"
    );
    expect(repromptCall?.body?.text).toBe("Must be 18 or older.");

    await waitFor(() => flows.hasActiveWaiter(chatId));
    const goodMsg: TelegramMessage = {
      message_id: 11,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private" },
      text: "25",
    };
    expect(await flows.tryHandleMessage(goodMsg, "25")).toBe(true);

    const textResult = await askPromise;
    expect(textResult.status).toBe("answered");
    expect(textResult.matched).toBe(true);
    expect(textResult.text).toBe("25");
    expect(textResult.source).toBe("unreplied");

    // 2. Inline button callback answer
    const btnPromise = flows.ask(chatId, "Choose plan:", {
      buttons: [
        { label: "Pro", value: "pro" },
        { label: "Free", value: "free" },
      ],
      timeoutMs: 5000,
    });

    await waitFor(() => flows.hasActiveWaiter(chatId));
    const pendingPrompts = repos.listPrompts({
      chatId,
      status: "pending",
    });
    const [activePrompt] = pendingPrompts;
    expect(activePrompt).toBeDefined();
    if (activePrompt === undefined) {
      throw new Error("Expected active prompt");
    }

    const cbQuery: TelegramCallbackQuery = {
      id: "cb-1",
      from: { id: chatId, is_bot: false, first_name: "Test" },
      data: encodeCallbackData(activePrompt.shortId, 0),
      message: {
        message_id: activePrompt.telegramMessageId ?? 101,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
      },
    };
    expect(await flows.tryHandleCallback(cbQuery)).toBe(true);

    const btnResult = await btnPromise;
    expect(btnResult.status).toBe("answered");
    expect(btnResult.matched).toBe(true);
    expect(btnResult.value).toBe("pro");
    expect(btnResult.source).toBe("button");
  });

  it("handles timeout and abort signal cancellation cleanly", async () => {
    const { flows, closedFooters } = setupFlows();
    const chatId = 55_002;

    const timedOut = await flows.ask(chatId, "Quick question?", {
      timeoutMs: 40,
    });
    expect(timedOut.status).toBe("timed_out");
    expect(timedOut.matched).toBe(false);
    expect(closedFooters.length).toBeGreaterThanOrEqual(1);

    const controller = new AbortController();
    const abortPromise = flows.ask(
      chatId,
      "Will be aborted?",
      { timeoutMs: 5000 },
      controller.signal
    );
    await waitFor(() => flows.hasActiveWaiter(chatId));
    controller.abort();

    const cancelled = await abortPromise;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.matched).toBe(false);
    expect(flows.hasActiveWaiter(chatId)).toBe(false);
  });
});
