import { once } from "node:events";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createFlowManager } from "../../src/bot/flows.js";
import { createTaskRegistry } from "../../src/bot/tasks.js";
import { createLogger } from "../../src/core/logger.js";
import type { Logger } from "../../src/core/logger.js";
import { openPulsegramDatabase } from "../../src/db/database.js";
import type { PulsegramDatabase } from "../../src/db/database.js";
import { createRepositories } from "../../src/db/repositories.js";
import { createHubEventBus } from "../../src/hub/events.js";
import { TG_PROMPT_FOOTERS } from "../../src/hub/messages.js";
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

  it("settles immediately if prompt is answered before waitForSingleAttempt subscribes", async () => {
    const { flows, repos } = setupFlows();
    const chatId = 55_003;

    const origSetMsgId = repos.setPromptTelegramMessageId;
    let answeredPromptId = "";
    vi.spyOn(repos, "setPromptTelegramMessageId").mockImplementation(
      (promptId, telegramMessageId) => {
        origSetMsgId(promptId, telegramMessageId);
        answeredPromptId = promptId;
        // Simulate an answer arriving in SQLite right before waitForSingleAttempt subscribes
        repos.answerPromptIfPending(promptId, {
          answerText: "early answer",
          answerValue: "early",
          answerSource: "button",
          answerMessageId: 777,
        });
      }
    );

    const result = await flows.ask(chatId, "Fast answer?", {
      timeoutMs: 5000,
    });

    expect(result.promptId).toBe(answeredPromptId);
    expect(result.status).toBe("answered");
    expect(result.matched).toBe(true);
    expect(result.text).toBe("early answer");
    expect(result.value).toBe("early");
    expect(flows.hasActiveWaiter(chatId)).toBe(false);
  });

  it("preserves real user answer if answer arrives concurrently with timeout or abort", async () => {
    const { flows, repos } = setupFlows();
    const chatId = 55_004;

    // Timeout race: expirePromptIfPending returns null because prompt was already answered
    const origExpire = repos.expirePromptIfPending;
    vi.spyOn(repos, "expirePromptIfPending").mockImplementation((promptId) => {
      repos.answerPromptIfPending(promptId, {
        answerText: "just in time",
        answerValue: "jit",
        answerSource: "reply",
        answerMessageId: 888,
      });
      return origExpire(promptId);
    });

    const timedOutRace = await flows.ask(chatId, "Race timeout?", {
      timeoutMs: 30,
    });
    expect(timedOutRace.status).toBe("answered");
    expect(timedOutRace.matched).toBe(true);
    expect(timedOutRace.text).toBe("just in time");
    expect(timedOutRace.value).toBe("jit");

    // Abort race: cancelPromptIfPending returns null because prompt was already answered
    const origCancel = repos.cancelPromptIfPending;
    vi.spyOn(repos, "cancelPromptIfPending").mockImplementation(
      (promptId, scope) => {
        repos.answerPromptIfPending(promptId, {
          answerText: "answered on cancel",
          answerValue: "aoc",
          answerSource: "reply",
          answerMessageId: 889,
        });
        return origCancel(promptId, scope);
      }
    );

    const controller = new AbortController();
    const abortRacePromise = flows.ask(
      chatId,
      "Race cancel?",
      { timeoutMs: 5000 },
      controller.signal
    );
    await waitFor(() => flows.hasActiveWaiter(chatId));
    controller.abort();

    const abortRace = await abortRacePromise;
    expect(abortRace.status).toBe("answered");
    expect(abortRace.matched).toBe(true);
    expect(abortRace.text).toBe("answered on cancel");
    expect(abortRace.value).toBe("aoc");
  });

  it("supports decoupled startAttempt, chunked waitAttempt, and finalizeAttempt", async () => {
    const { flows, repos, events } = setupFlows();
    const chatId = 55_005;

    const prompt = await flows.startAttempt({
      chatId,
      question: "Long prompt?",
      ttlMs: 10_000,
    });
    expect(flows.hasActiveWaiter(chatId)).toBe(true);

    // Chunk timeout does NOT expire the prompt or remove the waiter
    const chunk1 = await flows.waitAttempt(prompt.id, 30);
    expect(chunk1.kind).toBe("chunk_timeout");
    expect(repos.getPromptById(prompt.id)?.status).toBe("pending");
    expect(flows.hasActiveWaiter(chatId)).toBe(true);

    // Subsequent wait receives the answer
    const wait2 = flows.waitAttempt(prompt.id, 5000);
    const answered = repos.answerPromptIfPending(prompt.id, {
      answerText: "yes",
      answerValue: "yes",
      answerSource: "reply",
      answerMessageId: 901,
    });
    expect(answered).not.toBeNull();
    if (answered !== null) {
      events.emit("prompt.updated", answered);
    }

    const chunk2 = await wait2;
    expect(chunk2.kind).toBe("settled");
    if (chunk2.kind === "settled") {
      expect(chunk2.prompt.status).toBe("answered");
      expect(chunk2.prompt.answerValue).toBe("yes");
    }
    expect(flows.hasActiveWaiter(chatId)).toBe(false);

    // Finalizing an already-answered prompt preserves answered status
    const finalized = await flows.finalizeAttempt(prompt.id, "timed_out");
    expect(finalized.status).toBe("answered");
    expect(finalized.matched).toBe(true);
    expect(finalized.value).toBe("yes");
  });

  it("wakes waitAttempt immediately when cancelChatWaiter or a superseding startAttempt cancels the waiter", async () => {
    const { flows } = setupFlows();
    const chatId = 55_006;

    // 1. Live cancelChatWaiter wakes an in-flight waitAttempt immediately
    const p1 = await flows.startAttempt({
      chatId,
      question: "Prompt 1?",
      ttlMs: 30_000,
    });
    const startedAt = Date.now();
    const wait1 = flows.waitAttempt(p1.id, 60_000);
    flows.cancelChatWaiter(chatId);
    const out1 = await wait1;
    expect(out1.kind).toBe("aborted");
    expect(Date.now() - startedAt).toBeLessThan(2000);

    // Calling waitAttempt AFTER cancellation also returns aborted immediately
    const out1Again = await flows.waitAttempt(p1.id, 60_000);
    expect(out1Again.kind).toBe("aborted");
    await flows.finalizeAttempt(p1.id, "cancelled");

    // 2. A superseding startAttempt on the same chat wakes the prior waitAttempt immediately
    const p2 = await flows.startAttempt({
      chatId,
      question: "Prompt 2?",
      ttlMs: 30_000,
    });
    const wait2 = flows.waitAttempt(p2.id, 60_000);
    const p3 = await flows.startAttempt({
      chatId,
      question: "Prompt 3?",
      ttlMs: 30_000,
    });
    const out2 = await wait2;
    expect(out2.kind).toBe("aborted");
    expect(flows.hasActiveWaiter(chatId)).toBe(true);
    await flows.finalizeAttempt(p2.id, "cancelled");
    await flows.finalizeAttempt(p3.id, "cancelled");
  });

  it("protects sensitive answers from Telegram echo, SQLite persistence, and event bus while hydrating caller once and keeping buttons working", async () => {
    const { flows, repos, events, closedFooters } = setupFlows();
    const chatId = 55_007;
    const receivedMessages: unknown[] = [];
    const promptUpdates: unknown[] = [];
    const unsubMsg = events.on("message.received", (msg) => {
      receivedMessages.push(msg);
    });
    const unsubPrompt = events.on("prompt.updated", (prompt) => {
      promptUpdates.push(prompt);
    });

    try {
      const validatedTexts: (string | null)[] = [];
      const askPromise = flows.ask(chatId, "Enter secret passphrase:", {
        sensitive: true,
        buttons: [{ label: "Cancel", value: "cancel" }],
        validate: (res) => {
          validatedTexts.push(res.text);
          return (res.text ?? "").length >= 6 ? true : "Too short.";
        },
        maxReprompts: 2,
        timeoutMs: 5000,
      });

      await waitFor(() => flows.hasActiveWaiter(chatId));
      const badMsg: TelegramMessage = {
        message_id: 701,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        text: "abc",
      };
      expect(await flows.tryHandleMessage(badMsg, "abc")).toBe(true);

      await waitFor(
        () =>
          mockServer.calls.filter((c) => c.method === "sendMessage").length >= 2
      );
      await waitFor(() => flows.hasActiveWaiter(chatId));

      const secret = "s3cr3t-pass-999";
      const goodMsg: TelegramMessage = {
        message_id: 702,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        text: secret,
      };
      expect(await flows.tryHandleMessage(goodMsg, secret)).toBe(true);

      const result = await askPromise;
      expect(result.status).toBe("answered");
      expect(result.matched).toBe(true);
      expect(result.text).toBe(secret);
      expect(result.value).toBe(secret);
      expect(validatedTexts).toEqual(["abc", secret]);

      // User's Telegram messages were deleted
      const deleteCalls = mockServer.calls.filter(
        (c) => c.method === "deleteMessage"
      );
      expect(deleteCalls.map((c) => c.body?.message_id)).toEqual([701, 702]);

      // Masked footer used, never echoing raw secret
      expect(closedFooters).toEqual([
        TG_PROMPT_FOOTERS.answeredSensitive,
        TG_PROMPT_FOOTERS.answeredSensitive,
      ]);
      expect(JSON.stringify(closedFooters)).not.toContain(secret);
      expect(JSON.stringify(closedFooters)).not.toContain("abc");

      // SQLite prompts & messages tables do not contain the secrets
      const storedPrompts = repos.listPrompts({ chatId });
      expect(JSON.stringify(storedPrompts)).not.toContain(secret);
      expect(JSON.stringify(storedPrompts)).not.toContain("abc");
      expect(storedPrompts.every((p) => p.answerText === "[redacted]")).toBe(
        true
      );
      const storedMessages = repos.listMessages({ chatId });
      expect(storedMessages).toEqual([]);

      // Event bus never received raw secret or message.received
      expect(receivedMessages).toEqual([]);
      expect(promptUpdates.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(promptUpdates)).not.toContain(secret);
      expect(JSON.stringify(promptUpdates)).not.toContain("abc");

      // Inline Cancel button still works on a sensitive prompt without redaction
      const cancelPromise = flows.ask(chatId, "Enter another secret:", {
        sensitive: true,
        buttons: [{ label: "Cancel", value: "cancel" }],
        timeoutMs: 5000,
      });
      await waitFor(() => flows.hasActiveWaiter(chatId));
      const [pendingPrompt] = repos.listPrompts({ chatId, status: "pending" });
      expect(pendingPrompt).toBeDefined();
      if (pendingPrompt === undefined) {
        throw new Error("Expected pending prompt");
      }
      const cbQuery: TelegramCallbackQuery = {
        id: "cb-sensitive-cancel",
        from: { id: chatId, is_bot: false, first_name: "Test" },
        data: encodeCallbackData(pendingPrompt.shortId, 0),
        message: {
          message_id: pendingPrompt.telegramMessageId ?? 105,
          date: Math.floor(Date.now() / 1000),
          chat: { id: chatId, type: "private" },
        },
      };
      expect(await flows.tryHandleCallback(cbQuery)).toBe(true);
      const cancelResult = await cancelPromise;
      expect(cancelResult.status).toBe("answered");
      expect(cancelResult.source).toBe("button");
      expect(cancelResult.value).toBe("cancel");
      expect(cancelResult.text).toBe("Cancel");

      // Decoupled startAttempt/waitAttempt hydrates once and clears map entry
      const started = await flows.startAttempt({
        chatId,
        question: "Remote secret:",
        sensitive: true,
        ttlMs: 5000,
      });
      const remoteSecret = "remote-only-secret-42";
      const remoteMsg: TelegramMessage = {
        message_id: 703,
        date: Math.floor(Date.now() / 1000),
        chat: { id: chatId, type: "private" },
        text: remoteSecret,
      };
      expect(await flows.tryHandleMessage(remoteMsg, remoteSecret)).toBe(true);

      // Immediate already-settled waitAttempt hydrates real secret once
      const settled = await flows.waitAttempt(started.id, 1000);
      expect(settled.kind).toBe("settled");
      if (settled.kind === "settled") {
        expect(settled.prompt.answerText).toBe(remoteSecret);
        expect(settled.prompt.answerValue).toBe(remoteSecret);
      }
      // Subsequent lookup stays redacted because secret was deleted on read
      const afterRead = await flows.finalizeAttempt(started.id, "timed_out");
      expect(afterRead.text).toBe("[redacted]");
      expect(afterRead.value).toBe("[redacted]");
    } finally {
      unsubMsg();
      unsubPrompt();
    }
  });
});
