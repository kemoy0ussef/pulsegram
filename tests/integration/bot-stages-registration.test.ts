import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { inlineButton } from "../../src/bot/buttons.js";
import type { BotExtension } from "../../src/bot/types.js";
import { resolveConfig } from "../../src/core/config.js";
import { PulsegramError } from "../../src/core/errors.js";
import { createLogger } from "../../src/core/logger.js";
import { TG_BUTTONS } from "../../src/hub/messages.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { createClient } from "../../src/sdk/client.js";
import { encodeExtensionCallback } from "../../src/telegram/callback.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const ADMIN_ID = 81_000;
const USER_A = 81_001;
const USER_B = 81_002;
const REG_PASSWORD = "stage-test-password-123";

let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 1;
let nextMessageId = 900;

const callsFor = (method: string) =>
  mockServer.calls.filter((c) => c.method === method);

const hasSentText = (substr: string, chatId?: number): boolean =>
  callsFor("sendMessage").some(
    (c) =>
      (chatId === undefined || c.body?.chat_id === chatId) &&
      typeof c.body?.text === "string" &&
      c.body.text.includes(substr)
  );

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
  messageId = 200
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
        text: "Prompt",
      },
    },
  });
};

const startTestDaemon = async (
  extension: BotExtension,
  options?: {
    readonly password?: string | null | undefined;
    readonly seedAdmin?: boolean | undefined;
  }
): Promise<{ readonly daemon: HubDaemon; readonly ws: TempWorkspace }> => {
  const ws = createTempWorkspace("pulsegram-phase3-");
  workspaces.push(ws);
  const password =
    options?.password === null
      ? undefined
      : (options?.password ?? REG_PASSWORD);

  const config = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: password,
    adminUserId: ADMIN_ID,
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
    sweeperIntervalMs: 5000,
    sseHeartbeatMs: 5000,
    extension,
  });

  if (options?.seedAdmin !== false) {
    daemon.repos.upsertReceiver({
      userId: ADMIN_ID,
      username: "admin",
      firstName: "Admin",
    });
  }

  activeDaemons.push(daemon);
  return { daemon, ws };
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer();
});

afterEach(async () => {
  await Promise.all(
    activeDaemons.map(async (d) => {
      await d.close();
    })
  );
  activeDaemons.length = 0;
  for (const ws of workspaces) {
    ws.cleanup();
  }
  workspaces.length = 0;
  mockServer.reset();
});

afterAll(async () => {
  await mockServer.close();
});

describe("Phase 2 review bug fixes", () => {
  it("expires only the targeted flow prompt without affecting another chat's pending prompt", async () => {
    let askStatus = "";
    let timedOutPromptId = "";

    const { daemon } = await startTestDaemon({
      commands: [
        {
          name: "shortask",
          handler: async (ctx) => {
            const res = await ctx.ask("Quick question?", { timeoutMs: 80 });
            askStatus = res.status;
            timedOutPromptId = res.promptId;
          },
        },
      ],
    });

    // Another chat has an already-due pending prompt
    const otherPrompt = daemon.repos.createPrompt({
      chatId: USER_A,
      text: "Other chat prompt",
      expiresAt: Date.now() - 1000,
    });

    pushText(ADMIN_ID, "/shortask", "admin");
    await waitFor(() => askStatus === "timed_out");

    expect(daemon.repos.getPromptById(timedOutPromptId)?.status).toBe(
      "timed_out"
    );
    expect(daemon.repos.getPromptById(otherPrompt.id)?.status).toBe("pending");
  });

  it("aborts multi-step flow ctx.signal on built-in command escape hatch and on receiver leave", async () => {
    let step2Reached = false;
    let signalAbortedAfterStep1 = false;

    await startTestDaemon({
      commands: [
        {
          name: "wizard",
          handler: async (ctx) => {
            const first = await ctx.ask("Step 1?", { timeoutMs: 5000 });
            signalAbortedAfterStep1 = ctx.signal.aborted;
            if (first.status !== "answered" || ctx.signal.aborted) {
              return;
            }
            step2Reached = true;
            await ctx.ask("Step 2?", { timeoutMs: 5000 });
          },
        },
      ],
    });

    pushText(ADMIN_ID, "/wizard", "admin");
    await waitFor(() => hasSentText("Step 1?"));

    // Tap built-in /status escape hatch
    pushText(ADMIN_ID, "/status", "admin");
    await waitFor(() => signalAbortedAfterStep1);
    await delay(60);
    expect(step2Reached).toBe(false);
  });

  it("treats custom menu buttons and custom slash commands as escape hatches during admin password entry", async () => {
    const customHits: string[] = [];

    const { daemon } = await startTestDaemon({
      menuButtons: [
        {
          id: "dashboard",
          label: "DashboardBtn",
          handler: async (ctx) => {
            customHits.push("button:dashboard");
            await ctx.reply("Dashboard opened");
          },
        },
      ],
      commands: [
        {
          name: "pingcustom",
          handler: async (ctx) => {
            customHits.push("cmd:pingcustom");
            await ctx.reply("Custom pong");
          },
        },
      ],
    });

    // Enter awaiting-new-password mode via /password
    pushText(ADMIN_ID, "/password", "admin");
    await waitFor(() => hasSentText("باسورد"));

    // Tap custom menu button -> should cancel password entry and run custom button
    pushText(ADMIN_ID, "DashboardBtn", "admin");
    await waitFor(() => customHits.includes("button:dashboard"));

    // Verify registration password was NOT changed to "DashboardBtn"
    expect(daemon.repos.getState("registration_password_hash")).toBeNull();

    // Enter awaiting-new-password again, then escape with custom slash command
    pushText(ADMIN_ID, "/password", "admin");
    await delay(50);
    pushText(ADMIN_ID, "/pingcustom", "admin");
    await waitFor(() => customHits.includes("cmd:pingcustom"));
    expect(daemon.repos.getState("registration_password_hash")).toBeNull();
  });
});

describe("Phase 3 flexible registration, lifecycle stages, and copy overrides", () => {
  it("supports registration.mode: 'open' without requiring a password", async () => {
    const { daemon } = await startTestDaemon(
      {
        registration: { mode: "open" },
        stages: {
          afterRegister: {
            mode: "after",
            message: (ctx) => `Welcome aboard, ${String(ctx.receiver.userId)}!`,
          },
        },
      },
      { password: null }
    );

    pushText(USER_A, "/start", "alice");
    await waitFor(() => daemon.repos.isReceiverRegistered(USER_A));
    await waitFor(() => hasSentText(`Welcome aboard, ${String(USER_A)}!`));
  });

  it("supports beforeRegister multi-step onboarding via ctx.ask() + state and beforeFinalizeRegister gate", async () => {
    let allowFinalize = true;

    const { daemon } = await startTestDaemon(
      {
        registration: {
          beforeRegister: async (ctx) => {
            if (ctx.startPayload === "blocked") {
              return { action: "deny", message: "Invite denied" };
            }
            if (ctx.startPayload === "handled") {
              await ctx.reply("Handled manually");
              return { action: "handled" };
            }
            if (ctx.startPayload === "needpw") {
              return {
                action: "require_password",
                promptMessage: "Enter secret code:",
                ignoreStartPayload: true,
              };
            }
            const nameRes = await ctx.ask("What is your full name?", {
              timeoutMs: 5000,
            });
            if (nameRes.status !== "answered" || nameRes.text === null) {
              return { action: "deny", message: "Onboarding cancelled" };
            }
            await ctx.state.set("fullName", nameRes.text);
            return { action: "allow", skipPassword: true };
          },
          beforeFinalizeRegister: async (ctx) => {
            await Promise.resolve();
            if (!allowFinalize) {
              return {
                action: "deny",
                message: "Finalization blocked by policy",
              };
            }
            if (ctx.chatId === USER_B) {
              throw new Error("fail-closed test error");
            }
            return { action: "allow" };
          },
        },
      },
      { password: REG_PASSWORD }
    );

    // 1. Deny decision
    pushText(USER_A, "/start blocked", "alice");
    await waitFor(() => hasSentText("Invite denied"));
    expect(daemon.repos.isReceiverRegistered(USER_A)).toBe(false);

    // 2. Handled decision
    pushText(USER_A, "/start handled", "alice");
    await waitFor(() => hasSentText("Handled manually"));
    expect(daemon.repos.isReceiverRegistered(USER_A)).toBe(false);

    // 3. Multi-step onboarding -> allow with skipPassword: true
    pushText(USER_A, "/start", "alice");
    await waitFor(() => hasSentText("What is your full name?"));
    pushText(USER_A, "Alice Wonderland", "alice");
    await waitFor(() => daemon.repos.isReceiverRegistered(USER_A));
    expect(daemon.repos.getUserState(USER_A, "fullName")).toBe(
      "Alice Wonderland"
    );

    // 4. beforeFinalizeRegister fail-closed on throw
    pushText(USER_B, "/start", "bob");
    await waitFor(() => hasSentText("What is your full name?", USER_B));
    pushText(USER_B, "Bob", "bob");
    await delay(100);
    expect(daemon.repos.isReceiverRegistered(USER_B)).toBe(false);

    // 5. require_password with ignoreStartPayload + custom promptMessage
    allowFinalize = false;
    const userC = 81_003;
    pushText(userC, "/start needpw", "charlie");
    await waitFor(() => hasSentText("Enter secret code:", userC));
    pushText(userC, REG_PASSWORD, "charlie");
    await waitFor(() => hasSentText("Finalization blocked by policy", userC));
    expect(daemon.repos.isReceiverRegistered(userC)).toBe(false);
  });

  it("triggers lifecycle stage hooks and copy overrides across registration, help, unknownCommand, leave, and removedByAdmin", async () => {
    const stageEvents: string[] = [];

    const { daemon } = await startTestDaemon({
      copy: {
        buttons: {
          refresh: "CustomRefreshBtn",
        },
        messages: {
          helpHtml: "<b>Custom Copy Help</b>",
        },
      },
      stages: {
        unregisteredMessage: {
          mode: "replace",
          message: "Please tap /start first!",
        },
        beforeRegisterPrompt: {
          mode: "replace",
          message: "Custom password prompt",
        },
        invalidPassword: {
          mode: "replace",
          message: "Wrong password custom",
        },
        alreadyRegistered: {
          mode: "replace",
          message: "You are already in!",
        },
        help: {
          mode: "after",
          message: "Extra help footer",
        },
        unknownCommand: {
          mode: "replace",
          message: (ctx) => `Unknown cmd: ${ctx.command}`,
        },
        leave: {
          mode: "replace",
          message: "Goodbye from stage!",
          handler: () => {
            stageEvents.push("leave");
          },
        },
        removedByAdmin: {
          mode: "replace",
          message: "You were removed by admin stage!",
          handler: (ctx) => {
            stageEvents.push(`removed:${ctx.reason}`);
          },
        },
      },
    });

    // unregisteredMessage stage
    pushText(USER_A, "hello stranger", "alice");
    await waitFor(() => hasSentText("Please tap /start first!"));

    // beforeRegisterPrompt stage
    pushText(USER_A, "/start", "alice");
    await waitFor(() => hasSentText("Custom password prompt"));

    // invalidPassword stage
    pushText(USER_A, "wrong-pw", "alice");
    await waitFor(() => hasSentText("Wrong password custom"));

    // Register with valid password
    pushText(USER_A, REG_PASSWORD, "alice");
    await waitFor(() => daemon.repos.isReceiverRegistered(USER_A));

    // alreadyRegistered stage
    pushText(USER_A, "/start", "alice");
    await waitFor(() => hasSentText("You are already in!"));

    // help stage ("after" mode -> default custom copy helpHtml + Extra help footer)
    pushText(USER_A, "/help", "alice");
    await waitFor(() => hasSentText("Extra help footer"));
    expect(hasSentText("Custom Copy Help")).toBe(true);

    // unknownCommand stage
    pushText(USER_A, "/doesnotexist", "alice");
    await waitFor(() => hasSentText("Unknown cmd: doesnotexist"));

    // leave stage
    pushText(USER_A, "/leave", "alice");
    await waitFor(() => stageEvents.includes("leave"));
    expect(hasSentText("Goodbye from stage!")).toBe(true);

    // Re-register USER_A, then remove via HTTP DELETE /v1/receivers/:target -> triggers removedByAdmin stage
    daemon.repos.upsertReceiver({ userId: USER_A, username: "alice" });
    const client = createClient({
      mode: "hub",
      hubUrl: daemon.hubUrl,
      hubSecret: daemon.hubSecret,
      botToken: mockServer.botToken,
    });
    const removed = await client.removeReceiver(USER_A);
    expect(removed.removed).toBe(true);
    expect(stageEvents).toContain("removed:admin");
    expect(hasSentText("You were removed by admin stage!", USER_A)).toBe(true);

    // Verify custom button label in TG_BUTTONS didn't mutate default
    expect(TG_BUTTONS.refresh).not.toBe("CustomRefreshBtn");
  });
});

describe("Phase 3 outbound custom inlineButtons", () => {
  it("supports inlineButtons on send, broadcast, sendFile, editMessage, and ctx.replyFile without creating prompts", async () => {
    const actionHits: string[] = [];

    const { daemon } = await startTestDaemon({
      actions: [
        {
          id: "ack",
          handler: async (ctx) => {
            actionHits.push(`${ctx.actionId}:${ctx.payload ?? ""}`);
            await ctx.answer("Acknowledged!");
          },
        },
      ],
      commands: [
        {
          name: "senddoc",
          handler: async (ctx) => {
            await ctx.replyFile(
              { buffer: Buffer.from("hello file"), filename: "doc.txt" },
              {
                caption: "Doc with action",
                inlineButtons: [[inlineButton.action("Ack Doc", "ack", "doc")]],
              }
            );
          },
        },
      ],
    });

    daemon.repos.upsertReceiver({ userId: USER_A, username: "alice" });

    const client = createClient({
      mode: "hub",
      hubUrl: daemon.hubUrl,
      hubSecret: daemon.hubSecret,
      botToken: mockServer.botToken,
    });

    // 1. send with inlineButtons -> no prompt created, callback triggers extension action
    const sent = await client.send("Deploy alert", {
      to: ADMIN_ID,
      inlineButtons: [
        [
          inlineButton.action("Acknowledge", "ack", "deploy-1"),
          inlineButton.url("Dashboard", "https://example.com/deploy"),
        ],
      ],
    });
    expect(sent.promptId).toBeNull();
    expect(daemon.repos.listPrompts()).toHaveLength(0);

    const sendCall = callsFor("sendMessage").find(
      (c) =>
        typeof c.body?.text === "string" && c.body.text.includes("Deploy alert")
    );
    expect(sendCall?.body?.reply_markup).toEqual({
      inline_keyboard: [
        [
          {
            text: "Acknowledge",
            callback_data: encodeExtensionCallback("ack", "deploy-1"),
          },
          { text: "Dashboard", url: "https://example.com/deploy" },
        ],
      ],
    });

    // Tapping the button invokes extension.actions["ack"]
    pushCallback(ADMIN_ID, encodeExtensionCallback("ack", "deploy-1"));
    await waitFor(() => actionHits.includes("ack:deploy-1"));

    // 2. editMessage with inlineButtons
    expect(sent.telegramMessageId).not.toBeNull();
    if (sent.telegramMessageId !== null) {
      await client.editMessage(sent.telegramMessageId, "Deploy updated", {
        to: ADMIN_ID,
        inlineButtons: [[inlineButton.action("Retry", "ack", "retry-1")]],
      });
      const editCall = callsFor("editMessageText").at(-1);
      expect(editCall?.body?.reply_markup).toEqual({
        inline_keyboard: [
          [
            {
              text: "Retry",
              callback_data: encodeExtensionCallback("ack", "retry-1"),
            },
          ],
        ],
      });
    }

    // 3. broadcast with inlineButtons
    const broadcastRes = await client.broadcast("Broadcast alert", {
      all: true,
      inlineButtons: [[inlineButton.action("Ack All", "ack", "b1")]],
    });
    expect(broadcastRes.deliveredCount).toBe(2);
    expect(daemon.repos.listPrompts()).toHaveLength(0);

    // 4. sendFile with inlineButtons
    const fileRes = await client.sendFile(
      { buffer: Buffer.from("pdf bytes"), filename: "report.txt" },
      {
        to: ADMIN_ID,
        caption: "Report file",
        inlineButtons: [[inlineButton.action("Inspect", "ack", "f1")]],
      }
    );
    expect(fileRes.promptId).toBeNull();

    // 5. ctx.replyFile with inlineButtons
    pushText(ADMIN_ID, "/senddoc", "admin");
    await waitFor(() => callsFor("sendDocument").length >= 2);

    // 6. Rejects specifying both buttons and inlineButtons
    await expect(
      client.send("Invalid combo", {
        to: ADMIN_ID,
        buttons: ["Yes"],
        inlineButtons: [[inlineButton.action("Ack", "ack")]],
      })
    ).rejects.toThrow(PulsegramError);
  });
});
