import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { inlineButton } from "../../src/bot/buttons.js";
import type { BotExtension } from "../../src/bot/types.js";
import { resolveConfig } from "../../src/core/config.js";
import { createLogger } from "../../src/core/logger.js";
import { TG_PROMPT_FOOTERS } from "../../src/hub/messages.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import {
  encodeCallbackData,
  encodeExtensionCallback,
} from "../../src/telegram/callback.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const OWNER_ID = 71_000;
const GUEST_ID = 71_002;
const REG_PASSWORD = "ext-test-password-123";

let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 1;
let nextMessageId = 500;

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 4000,
  deadline = Date.now() + timeoutMs
): Promise<void> => {
  if (predicate()) {
    return;
  }
  if (Date.now() > deadline) {
    throw new Error("Timed out waiting for condition");
  }
  await delay(15);
  await waitFor(predicate, timeoutMs, deadline);
};

const pushText = (userId: number, text: string, username = "user"): void => {
  const updateId = nextUpdateId;
  nextUpdateId += 1;
  const messageId = nextMessageId;
  nextMessageId += 1;
  mockServer.pushUpdate({
    update_id: updateId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: "private", username, first_name: username },
      from: {
        id: userId,
        is_bot: false,
        first_name: username,
        username,
      },
      text,
    },
  });
};

const pushCallback = (
  userId: number,
  data: string,
  callbackId = `cb-${String(nextUpdateId)}`,
  messageId = 100
): void => {
  const updateId = nextUpdateId;
  nextUpdateId += 1;
  mockServer.pushUpdate({
    update_id: updateId,
    callback_query: {
      id: callbackId,
      from: { id: userId, is_bot: false, first_name: "User" },
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private" },
        text: "Prompt message",
      },
    },
  });
};

const startExtDaemon = async (
  extension: BotExtension,
  options?: { readonly adminUserId?: number | undefined }
): Promise<HubDaemon> => {
  const ws = createTempWorkspace("pulsegram-ext-");
  workspaces.push(ws);
  const config = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: REG_PASSWORD,
    adminUserId: options?.adminUserId ?? OWNER_ID,
    hubHost: "127.0.0.1",
    dataDir: ws.dir,
    apiBaseUrl: mockServer.baseUrl,
    env: {},
  });

  const daemon = await startHubDaemon({
    config,
    listenPort: 0,
    logger: createLogger({ level: "silent" }),
    pollTimeoutSeconds: 1,
    sweeperIntervalMs: 50,
    sseHeartbeatMs: 5000,
    extension,
  });

  daemon.repos.upsertReceiver({
    userId: OWNER_ID,
    username: "owner",
    firstName: "Owner",
  });
  activeDaemons.push(daemon);
  return daemon;
};

const sendCalls = () =>
  mockServer.calls.filter((c) => c.method === "sendMessage");

const answerCbCalls = () =>
  mockServer.calls.filter((c) => c.method === "answerCallbackQuery");

const editTextCalls = () =>
  mockServer.calls.filter((c) => c.method === "editMessageText");

describe("Hub bot extension integration", () => {
  beforeAll(async () => {
    mockServer = await createMockTelegramServer();
  });

  afterEach(async () => {
    await Promise.all(
      activeDaemons.splice(0).map(async (daemon) => {
        await daemon.close();
      })
    );
    for (const ws of workspaces.splice(0)) {
      ws.cleanup();
    }
    mockServer.reset();
  });

  afterAll(async () => {
    await mockServer.close();
  });

  it("runs multi-step ctx.ask() from a custom menu button without deadlocking the poller and persists ctx.state", async () => {
    const results: string[] = [];

    const daemon = await startExtDaemon({
      menuButtons: [
        {
          id: "wizard",
          label: "Start Wizard",
          handler: async (ctx) => {
            const nameRes = await ctx.ask("What is your name?", {
              timeoutMs: 5000,
            });
            const planRes = await ctx.ask("Pick a tier:", {
              buttons: [
                { label: "Starter", value: "starter" },
                { label: "Pro", value: "pro" },
              ],
              timeoutMs: 5000,
            });
            await ctx.state.set("wizard_summary", {
              name: nameRes.text,
              plan: planRes.value,
            });
            results.push(`${nameRes.text ?? ""}:${planRes.value ?? ""}`);
            await ctx.reply("Wizard complete!");
          },
        },
      ],
    });

    pushText(OWNER_ID, "Start Wizard");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "What is your name?")
    );

    pushText(OWNER_ID, "Alice");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "Pick a tier:")
    );

    const pending = daemon.repos.listPrompts({
      chatId: OWNER_ID,
      status: "pending",
    });
    const [tierPrompt] = pending;
    expect(tierPrompt).toBeDefined();
    if (tierPrompt === undefined) {
      throw new Error("Expected pending tier prompt");
    }

    pushCallback(OWNER_ID, encodeCallbackData(tierPrompt.shortId, 1));
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "Wizard complete!")
    );

    expect(results).toEqual(["Alice:pro"]);
    expect(daemon.repos.getUserState(OWNER_ID, "wizard_summary")).toEqual({
      name: "Alice",
      plan: "pro",
    });
  });

  it("cancels previous in-flight ctx.ask() under cancel-previous concurrency policy", async () => {
    const outcomes: string[] = [];

    await startExtDaemon({
      menuButtons: [
        {
          id: "first",
          label: "First Flow",
          handler: async (ctx) => {
            const res = await ctx.ask("First prompt?", { timeoutMs: 5000 });
            outcomes.push(`first:${res.status}`);
          },
        },
        {
          id: "second",
          label: "Second Flow",
          handler: async (ctx) => {
            await ctx.reply("Second flow started");
            outcomes.push("second:done");
          },
        },
      ],
    });

    pushText(OWNER_ID, "First Flow");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "First prompt?")
    );

    pushText(OWNER_ID, "Second Flow");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "Second flow started")
    );
    await waitFor(() => outcomes.includes("first:cancelled"));

    expect(outcomes).toContain("first:cancelled");
    expect(outcomes).toContain("second:done");
  });

  it("routes custom inline actions with payloads, edit/answer, auto-spinner, onError isolation, and access control", async () => {
    const seenPayloads: (string | undefined)[] = [];
    const caughtErrors: string[] = [];

    const daemon = await startExtDaemon({
      actions: [
        {
          id: "pick",
          handler: async (ctx) => {
            seenPayloads.push(ctx.payload);
            await ctx.answer("Picked!");
            await ctx.edit({
              text: "Updated card",
              inlineButtons: [[inlineButton.action("Again", "silent_act")]],
            });
          },
        },
        {
          id: "silent_act",
          handler: async () => {
            await Promise.resolve();
            // Intentionally does not call ctx.answer() -> safety net must answer spinner
          },
        },
        {
          id: "boom",
          handler: async () => {
            await Promise.resolve();
            throw new Error("action failure");
          },
        },
        {
          id: "guest_ok",
          access: "unregistered",
          handler: async (ctx) => {
            await ctx.answer("Guest allowed");
          },
        },
        {
          id: "admin_only",
          access: "admin",
          handler: async (ctx) => {
            await ctx.answer("Admin ok");
          },
        },
      ],
      onError: (error) => {
        caughtErrors.push(
          error instanceof Error ? error.message : String(error)
        );
      },
    });

    // Add a regular subscriber (non-admin because adminUserId === OWNER_ID)
    const SUB_ID = 71_005;
    daemon.repos.upsertReceiver({
      userId: SUB_ID,
      username: "sub",
      firstName: "Sub",
    });

    // 1. Action with colon-containing payload + answer + edit
    pushCallback(
      OWNER_ID,
      encodeExtensionCallback("pick", "item:42"),
      "cb-pick"
    );
    await waitFor(() =>
      editTextCalls().some((c) => c.body?.text === "Updated card")
    );
    expect(seenPayloads).toEqual(["item:42"]);
    expect(
      answerCbCalls().some(
        (c) =>
          c.body?.callback_query_id === "cb-pick" && c.body?.text === "Picked!"
      )
    ).toBe(true);

    // 2. Auto-spinner safety net when handler doesn't call ctx.answer()
    pushCallback(OWNER_ID, encodeExtensionCallback("silent_act"), "cb-silent");
    await waitFor(() =>
      answerCbCalls().some((c) => c.body?.callback_query_id === "cb-silent")
    );

    // 3. onError isolation + spinner still answered
    pushCallback(OWNER_ID, encodeExtensionCallback("boom"), "cb-boom");
    await waitFor(
      () =>
        caughtErrors.includes("action failure") &&
        answerCbCalls().some((c) => c.body?.callback_query_id === "cb-boom")
    );

    // 4 & 5. Access control: unregistered denied on default ("registered") action,
    // allowed on "unregistered" action
    pushCallback(
      GUEST_ID,
      encodeExtensionCallback("pick", "x"),
      "cb-guest-denied"
    );
    pushCallback(GUEST_ID, encodeExtensionCallback("guest_ok"), "cb-guest-ok");
    await waitFor(() =>
      answerCbCalls().some(
        (c) =>
          c.body?.callback_query_id === "cb-guest-ok" &&
          c.body?.text === "Guest allowed"
      )
    );
    expect(seenPayloads).toEqual(["item:42"]);
    expect(
      answerCbCalls().some(
        (c) => c.body?.callback_query_id === "cb-guest-denied"
      )
    ).toBe(false);

    // 6. Access control: non-admin denied on "admin" action
    pushCallback(
      SUB_ID,
      encodeExtensionCallback("admin_only"),
      "cb-sub-denied"
    );
    await waitFor(() =>
      answerCbCalls().some(
        (c) =>
          c.body?.callback_query_id === "cb-sub-denied" &&
          c.body?.text !== "Admin ok"
      )
    );
  });

  it("syncs custom slash commands to setMyCommands, parses args, runs middleware with locals, and supports renamed/hidden built-ins", async () => {
    const trace: string[] = [];

    await startExtDaemon({
      keyboard: {
        hideBuiltins: ["password"],
        builtinLabels: {
          status: "Bot Status",
        },
      },
      middleware: [
        async (ctx, proceed) => {
          trace.push("mw1:before");
          ctx.locals.tag = "traced";
          await proceed();
          trace.push("mw1:after");
        },
      ],
      commands: [
        {
          name: "ping",
          description: "Ping with args",
          showInMenu: true,
          handler: async (ctx) => {
            const tag =
              typeof ctx.locals.tag === "string" ? ctx.locals.tag : "";
            trace.push(`cmd:${ctx.command}:${ctx.args}:${tag}`);
            await ctx.reply(`pong ${ctx.args}`);
          },
        },
      ],
    });

    // Verify setMyCommands synced custom command
    await waitFor(() =>
      mockServer.calls.some((c) => c.method === "setMyCommands")
    );
    const setCmdCall = mockServer.calls.find(
      (c) => c.method === "setMyCommands"
    );
    expect(setCmdCall).toBeDefined();
    const syncedCmds = Array.isArray(setCmdCall?.body?.commands)
      ? setCmdCall.body.commands
      : [];
    expect(syncedCmds).toContainEqual({
      command: "ping",
      description: "Ping with args",
    });

    // Trigger custom slash command with args
    pushText(OWNER_ID, "/ping hello world");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "pong hello world")
    );
    expect(trace).toEqual([
      "mw1:before",
      "cmd:ping:hello world:traced",
      "mw1:after",
    ]);

    // Trigger renamed built-in button label ("Bot Status")
    const beforeCount = sendCalls().length;
    pushText(OWNER_ID, "Bot Status");
    await waitFor(() => sendCalls().length > beforeCount);

    // Check /menu omits hidden "password" and uses renamed "Bot Status"
    const beforeMenu = sendCalls().length;
    pushText(OWNER_ID, "/menu");
    await waitFor(() => sendCalls().length > beforeMenu);
    const menuCall = sendCalls().at(-1);
    const serializedMarkup = JSON.stringify(menuCall?.body?.reply_markup ?? {});
    expect(serializedMarkup).toContain("Bot Status");
    expect(serializedMarkup).not.toContain("الباسورد");
  });

  it("routes unrecognized text to onMessage without interfering with active ctx.ask() prompts", async () => {
    const fallbackSeen: string[] = [];
    const promptAnswers: string[] = [];

    await startExtDaemon({
      menuButtons: [
        {
          id: "ask_me",
          label: "Ask Me",
          handler: async (ctx) => {
            const res = await ctx.ask("Reply now:", { timeoutMs: 5000 });
            promptAnswers.push(res.text ?? "");
            await ctx.reply("Got answer");
          },
        },
      ],
      onMessage: async (ctx) => {
        fallbackSeen.push(ctx.text);
        await ctx.reply(`echo:${ctx.text}`);
      },
    });

    // Fallback when no prompt is active
    pushText(OWNER_ID, "freeform message");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "echo:freeform message")
    );
    expect(fallbackSeen).toEqual(["freeform message"]);

    // During active ctx.ask(), text goes to prompt, NOT onMessage
    pushText(OWNER_ID, "Ask Me");
    await waitFor(() => sendCalls().some((c) => c.body?.text === "Reply now:"));
    pushText(OWNER_ID, "prompt reply");
    await waitFor(() => sendCalls().some((c) => c.body?.text === "Got answer"));
    expect(promptAnswers).toEqual(["prompt reply"]);
    expect(fallbackSeen).toEqual(["freeform message"]);
  });

  it("drains an in-flight ctx.ask() cleanly on daemon.close()", async () => {
    let askStatus: string | undefined;

    const daemon = await startExtDaemon({
      menuButtons: [
        {
          id: "hang",
          label: "Long Ask",
          handler: async (ctx) => {
            const res = await ctx.ask("Waiting forever...", {
              timeoutMs: 60_000,
            });
            askStatus = res.status;
          },
        },
      ],
    });

    pushText(OWNER_ID, "Long Ask");
    await waitFor(() =>
      sendCalls().some((c) => c.body?.text === "Waiting forever...")
    );

    const startClose = Date.now();
    await daemon.close();
    const idx = activeDaemons.indexOf(daemon);
    if (idx !== -1) {
      activeDaemons.splice(idx, 1);
    }

    expect(Date.now() - startClose).toBeLessThan(3000);
    expect(askStatus).toBe("cancelled");
  });

  it("handles in-process sensitive ctx.ask() without leaking secrets to Telegram, SQLite, or SSE and preserves Cancel button", async () => {
    const validatedInputs: (string | null)[] = [];
    const capturedResults: {
      readonly text: string | null;
      readonly value: string | null;
      readonly source: string | null;
    }[] = [];

    const daemon = await startExtDaemon({
      commands: [
        {
          name: "secret",
          handler: async (ctx) => {
            const res = await ctx.ask("Enter API secret:", {
              sensitive: true,
              buttons: [{ label: "Cancel", value: "cancel" }],
              timeoutMs: 5000,
              validate: (ans) => {
                validatedInputs.push(ans.text);
                if (ans.source === "button") {
                  return true;
                }
                return (ans.text ?? "").startsWith("sk-")
                  ? true
                  : "Secret must start with sk-.";
              },
            });
            capturedResults.push({
              text: res.text,
              value: res.value,
              source: res.source,
            });
            await ctx.reply("Secret flow done");
          },
        },
      ],
    });

    const sseAbort = new AbortController();
    const sseChunks: string[] = [];
    const sseRes = await fetch(`${daemon.hubUrl}/v1/events`, {
      headers: { authorization: `Bearer ${daemon.hubSecret}` },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    const decoder = new TextDecoder();
    const pumpSse = async (): Promise<void> => {
      if (reader === undefined) {
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          return;
        }
        const chunk: unknown = next.value;
        if (chunk instanceof Uint8Array) {
          sseChunks.push(decoder.decode(chunk, { stream: true }));
        }
        await pumpSse();
      } catch {
        // Expected on abort
      }
    };
    const sseDone = pumpSse();

    try {
      const badSecret = "bad-secret-value";
      const realSecret = "sk-inproc-top-secret-123";

      pushText(OWNER_ID, "/secret");
      await waitFor(() =>
        sendCalls().some((c) => c.body?.text === "Enter API secret:")
      );

      pushText(OWNER_ID, badSecret);
      await waitFor(() =>
        sendCalls().some((c) => c.body?.text === "Secret must start with sk-.")
      );

      pushText(OWNER_ID, realSecret);
      await waitFor(() =>
        sendCalls().some((c) => c.body?.text === "Secret flow done")
      );
      await waitFor(
        () =>
          editTextCalls().filter(
            (c) =>
              typeof c.body?.text === "string" &&
              c.body.text.includes(TG_PROMPT_FOOTERS.answeredSensitive)
          ).length >= 2
      );

      expect(validatedInputs).toEqual([badSecret, realSecret]);
      expect(capturedResults[0]).toEqual({
        text: realSecret,
        value: realSecret,
        source: "unreplied",
      });

      // Both user secret messages were deleted
      const deleteCalls = mockServer.calls.filter(
        (c) => c.method === "deleteMessage"
      );
      expect(deleteCalls.length).toBeGreaterThanOrEqual(2);

      // Edited prompt messages use masked footer and never echo secrets
      const editsJson = JSON.stringify(editTextCalls());
      expect(editsJson).toContain(TG_PROMPT_FOOTERS.answeredSensitive);
      expect(editsJson).not.toContain(badSecret);
      expect(editsJson).not.toContain(realSecret);

      // SQLite prompts and messages tables do not contain secrets
      const promptsJson = JSON.stringify(
        daemon.repos.listPrompts({ chatId: OWNER_ID })
      );
      const messagesJson = JSON.stringify(
        daemon.repos.listMessages({ chatId: OWNER_ID })
      );
      expect(promptsJson).toContain("[redacted]");
      expect(promptsJson).not.toContain(badSecret);
      expect(promptsJson).not.toContain(realSecret);
      expect(messagesJson).not.toContain(badSecret);
      expect(messagesJson).not.toContain(realSecret);

      // SSE prompt.updated and message.received events do not contain secrets
      await waitFor(() => sseChunks.join("").includes("prompt.updated"));
      const ssePayload = sseChunks.join("");
      expect(ssePayload).not.toContain(badSecret);
      expect(ssePayload).not.toContain(realSecret);

      // Inline Cancel button still works on sensitive prompt
      const beforeSecondDone = sendCalls().filter(
        (c) => c.body?.text === "Secret flow done"
      ).length;
      pushText(OWNER_ID, "/secret");
      await waitFor(
        () =>
          daemon.repos.listPrompts({ chatId: OWNER_ID, status: "pending" })
            .length === 1
      );
      const [pending] = daemon.repos.listPrompts({
        chatId: OWNER_ID,
        status: "pending",
      });
      if (pending === undefined) {
        throw new Error("Expected pending sensitive prompt");
      }
      pushCallback(OWNER_ID, encodeCallbackData(pending.shortId, 0));
      await waitFor(
        () =>
          sendCalls().filter((c) => c.body?.text === "Secret flow done")
            .length > beforeSecondDone
      );
      expect(capturedResults[1]).toEqual({
        text: "Cancel",
        value: "cancel",
        source: "button",
      });
    } finally {
      sseAbort.abort();
      await sseDone;
    }
  });
});
