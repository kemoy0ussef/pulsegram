import { writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createBot } from "../../src/bot/builder.js";
import type { RunningBot } from "../../src/bot/builder.js";
import { inlineButton } from "../../src/bot/buttons.js";
import type { GlobalCliFlags } from "../../src/cli/args.js";
import { runDaemonCommand } from "../../src/cli/commands.js";
import { createLogger } from "../../src/core/logger.js";
import { encodeExtensionCallback } from "../../src/telegram/callback.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const USER_1 = 91_001;
const USER_2 = 91_002;

let mockServer: MockTelegramServer;
const activeBots: RunningBot[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 1;
let nextMessageId = 1200;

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

const pushText = (userId: number, text: string, username = "sdkuser"): void => {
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

const pushCallback = (userId: number, data: string, messageId = 500): void => {
  const updateId = nextUpdateId;
  nextUpdateId += 1;
  mockServer.pushUpdate({
    update_id: updateId,
    callback_query: {
      id: `cb_${String(updateId)}`,
      from: {
        id: userId,
        is_bot: false,
        first_name: "sdkuser",
        username: "sdkuser",
      },
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: userId, type: "private", username: "sdkuser" },
        text: "Prompt",
      },
      data,
    },
  });
};

const makeWorkspace = (): string => {
  const ws = createTempWorkspace("pulsegram-bot-sdk-cli-");
  workspaces.push(ws);
  return ws.dir;
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer();
});

afterEach(async () => {
  const toStop = activeBots.splice(0);
  await Promise.all(
    toStop.map(async (running) => {
      await running.stop();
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

describe("createBot SDK end-to-end", () => {
  it("runs open registration, menu button, ctx.ask + ctx.state, custom command, inline action, and outbound client inlineButtons", async () => {
    const dataDir = makeWorkspace();
    const bot = createBot({
      botToken: mockServer.botToken,
      apiBaseUrl: mockServer.baseUrl,
      dataDir,
      hubHost: "127.0.0.1",
      logger: createLogger({ level: "silent" }),
    })
      .registration({ mode: "open" })
      .stage("afterRegister", "Open welcome complete!")
      .menuButton({
        id: "set_name",
        label: "Set Name",
        handler: async (ctx) => {
          const answer = await ctx.ask("What is your display name?");
          if (answer.status === "answered" && answer.text !== undefined) {
            await ctx.state.set("displayName", answer.text);
            await ctx.reply(`Saved name: ${answer.text}`);
          }
        },
      })
      .command("whoami", async (ctx) => {
        const name = await ctx.state.get("displayName");
        await ctx.reply(
          `You are ${typeof name === "string" ? name : "unknown"}`
        );
      })
      .action("ack", async (ctx) => {
        await ctx.answer(`Ack ${ctx.payload ?? ""}`);
        await ctx.reply(`Action acked: ${ctx.payload ?? ""}`);
      });

    const running = await bot.start({
      listenPort: 0,
      pollTimeoutSeconds: 1,
      sweeperIntervalMs: 5000,
    });
    activeBots.push(running);

    // 1. Open registration
    pushText(USER_1, "/start", "alice");
    await waitFor(() => hasSentText("Open welcome complete!", USER_1));

    // 2. Outbound send + broadcast with custom inlineButtons via running.client
    const handle = await running.client.send("Alert with action", {
      to: USER_1,
      inlineButtons: [[inlineButton.action("Acknowledge", "ack", "job-42")]],
    });
    expect(handle.telegramMessageId).toBeGreaterThan(0);

    const broadcastRes = await running.client.broadcast("Broadcast action", {
      all: true,
      inlineButtons: [[inlineButton.url("Docs", "https://example.com")]],
    });
    expect(broadcastRes.results.length).toBe(1);

    // 3. Trigger custom inline action callback
    pushCallback(
      USER_1,
      encodeExtensionCallback("ack", "job-42"),
      handle.telegramMessageId ?? 500
    );
    await waitFor(() => hasSentText("Action acked: job-42", USER_1));

    // 4. Custom menu button -> ctx.ask -> ctx.state -> custom command
    pushText(USER_1, "Set Name", "alice");
    await waitFor(() => hasSentText("What is your display name?", USER_1));

    pushText(USER_1, "Alice Wonder", "alice");
    await waitFor(() => hasSentText("Saved name: Alice Wonder", USER_1));

    pushText(USER_1, "/whoami", "alice");
    await waitFor(() => hasSentText("You are Alice Wonder", USER_1));
  });

  it("blocks mutations and double-start while active, and allows clean stop + restart", async () => {
    const dataDir = makeWorkspace();
    const bot = createBot({
      botToken: mockServer.botToken,
      apiBaseUrl: mockServer.baseUrl,
      dataDir,
      hubHost: "127.0.0.1",
      logger: createLogger({ level: "silent" }),
    }).registration({ mode: "open" });

    const first = await bot.start({
      listenPort: 0,
      startPoller: false,
      sweeperIntervalMs: 5000,
    });
    activeBots.push(first);

    expect(() =>
      bot.command("late", async () => {
        await Promise.resolve();
      })
    ).toThrow(/running/iu);

    await expect(
      bot.start({ listenPort: 0, startPoller: false })
    ).rejects.toThrow(/already running/iu);

    await first.stop();
    await first.closed;
    activeBots.pop();

    // Mutating after stop is allowed, and restarting works cleanly
    bot.command("afterstop", async (ctx) => {
      await ctx.reply("restarted");
    });

    const second = await bot.start({
      listenPort: 0,
      startPoller: false,
      sweeperIntervalMs: 5000,
    });
    activeBots.push(second);
    expect(second.hubUrl).toContain("http://127.0.0.1:");

    await second.stop();
    await second.closed;
    activeBots.pop();
  });

  it("does not leave user stuck in awaitingPassword when beforeRegister requests password with none configured", async () => {
    const dataDir = makeWorkspace();
    const bot = createBot({
      botToken: mockServer.botToken,
      apiBaseUrl: mockServer.baseUrl,
      dataDir,
      hubHost: "127.0.0.1",
      logger: createLogger({ level: "silent" }),
    }).registration({
      mode: "password",
      beforeRegister: () => ({ action: "require_password" }),
    });

    const running = await bot.start({
      listenPort: 0,
      pollTimeoutSeconds: 1,
      sweeperIntervalMs: 5000,
    });
    activeBots.push(running);

    pushText(USER_2, "/start", "bob");
    await delay(200);

    const attempt = running.daemon.repos.getRegistrationAttempt(USER_2);
    expect(attempt?.awaitingPassword ?? false).toBe(false);
    expect(running.daemon.repos.getReceiverById(USER_2)).toBeNull();
  });
});

describe("CLI daemon --extension support", () => {
  it("fails fast on a broken extension file in runDaemonCommand", async () => {
    const dataDir = makeWorkspace();
    const brokenFile = path.join(dataDir, "broken-ext.mjs");
    writeFileSync(
      brokenFile,
      `export default { commands: [{ name: "INVALID COMMAND!", handler: async () => {} }] };\n`,
      "utf-8"
    );

    const globals: GlobalCliFlags = {
      json: false,
      help: false,
      version: false,
      dataDir,
      hubPort: 48_921,
      noSpawn: false,
      noFallback: false,
    };

    const prevToken = process.env.PULSEGRAM_BOT_TOKEN;
    const prevBase = process.env.PULSEGRAM_API_BASE_URL;
    process.env.PULSEGRAM_BOT_TOKEN = mockServer.botToken;
    process.env.PULSEGRAM_API_BASE_URL = mockServer.baseUrl;
    try {
      await expect(
        runDaemonCommand(
          ["start", "--foreground", "--extension", brokenFile],
          globals
        )
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    } finally {
      if (prevToken === undefined) {
        delete process.env.PULSEGRAM_BOT_TOKEN;
      } else {
        process.env.PULSEGRAM_BOT_TOKEN = prevToken;
      }
      if (prevBase === undefined) {
        delete process.env.PULSEGRAM_API_BASE_URL;
      } else {
        process.env.PULSEGRAM_API_BASE_URL = prevBase;
      }
    }
  });

  it("loads a valid --extension module in foreground daemon and stops cleanly on SIGINT", async () => {
    const dataDir = makeWorkspace();
    const extFile = path.join(dataDir, "valid-ext.mjs");
    writeFileSync(
      extFile,
      `export default {
        registration: { mode: "open" },
        stages: { afterRegister: "CLI extension loaded!" },
      };\n`,
      "utf-8"
    );

    const globals: GlobalCliFlags = {
      json: false,
      help: false,
      version: false,
      dataDir,
      hubPort: 48_922,
      noSpawn: false,
      noFallback: false,
    };

    const prevToken = process.env.PULSEGRAM_BOT_TOKEN;
    const prevBase = process.env.PULSEGRAM_API_BASE_URL;
    process.env.PULSEGRAM_BOT_TOKEN = mockServer.botToken;
    process.env.PULSEGRAM_API_BASE_URL = mockServer.baseUrl;
    try {
      const runPromise = runDaemonCommand(
        ["start", "--foreground", "--extension", extFile],
        globals
      );

      // Push /start to verify the extension's open registration + stage hook ran
      await delay(150);
      pushText(USER_1, "/start", "cliuser");
      await waitFor(() => hasSentText("CLI extension loaded!", USER_1));

      process.emit("SIGINT", "SIGINT");
      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
    } finally {
      if (prevToken === undefined) {
        delete process.env.PULSEGRAM_BOT_TOKEN;
      } else {
        process.env.PULSEGRAM_BOT_TOKEN = prevToken;
      }
      if (prevBase === undefined) {
        delete process.env.PULSEGRAM_API_BASE_URL;
      } else {
        process.env.PULSEGRAM_API_BASE_URL = prevBase;
      }
    }
  });
});
