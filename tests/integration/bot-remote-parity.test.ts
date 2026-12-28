import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { createBot, defineBot } from "../../src/bot/builder.js";
import { resolveConfig } from "../../src/core/config.js";
import { TG_PROMPT_FOOTERS } from "../../src/hub/messages.js";
import { startHubDaemon } from "../../src/hub/server.js";
import { createClient } from "../../src/sdk/client.js";
import {
  encodeCallbackData,
  encodeExtensionCallback,
} from "../../src/telegram/callback.js";
import type { TelegramUpdate, TelegramUser } from "../../src/telegram/types.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const workspaces: TempWorkspace[] = [];

const makeTempDir = (): string => {
  const ws = createTempWorkspace("pulsegram-remote-parity-");
  workspaces.push(ws);
  return ws.dir;
};

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

let nextUpdateId = 1000;
let nextMessageId = 5000;

const makeUser = (id: number, name = "Alice"): TelegramUser => ({
  id,
  is_bot: false,
  first_name: name,
  username: name.toLowerCase(),
});

const pushText = (
  mock: MockTelegramServer,
  user: TelegramUser,
  text: string
): number => {
  const messageId = nextMessageId;
  nextMessageId += 1;
  const update: TelegramUpdate = {
    update_id: nextUpdateId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: user.id, type: "private", first_name: user.first_name },
      from: user,
      text,
    },
  };
  nextUpdateId += 1;
  mock.pushUpdate(update);
  return messageId;
};

const pushCallback = (
  mock: MockTelegramServer,
  user: TelegramUser,
  callbackId: string,
  data: string,
  messageId = 9001
): void => {
  const update: TelegramUpdate = {
    update_id: nextUpdateId,
    callback_query: {
      id: callbackId,
      from: user,
      data,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: user.id, type: "private", first_name: user.first_name },
        text: "original",
      },
    },
  };
  nextUpdateId += 1;
  mock.pushUpdate(update);
};

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await delay(25);
    await poll();
  };
  await poll();
};

const getSentTexts = (mock: MockTelegramServer, chatId?: number): string[] =>
  mock.calls
    .filter(
      (c) =>
        c.method === "sendMessage" &&
        (chatId === undefined || c.body?.chat_id === chatId)
    )
    .map((c) => (typeof c.body?.text === "string" ? c.body.text : ""));

const startVanillaHub = async (mock: MockTelegramServer, dataDir: string) => {
  const config = resolveConfig(
    {
      botToken: mock.botToken,
      apiBaseUrl: mock.baseUrl,
      dataDir,
      hubPort: 49_200,
      loadDotEnv: false,
    },
    { requireAuth: true }
  );
  return await startHubDaemon({ config, listenPort: 0 });
};

describe("Phase 5: Remote Execution Bridge Parity & Resilience", () => {
  it("executes commands, state, menu buttons, actions, ctx.ask, stages, middleware, and file replies over bot.connect()", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);
    const middlewareTrace: string[] = [];
    const onMessageTexts: string[] = [];

    const bot = createBot({
      dataDir: dir,
      loadDotEnv: false,
    })
      .registration({
        mode: "open",
        beforeRegister: async (ctx) => {
          await Promise.resolve();
          if (ctx.chatId === 999) {
            return { action: "deny", message: "Access denied remotely" };
          }
          return { action: "allow" };
        },
      })
      .stage("afterRegister", {
        mode: "replace",
        message: (ctx) =>
          `Welcome remotely, ${ctx.user?.first_name ?? "friend"}!`,
      })
      .stage("unknownCommand", {
        mode: "replace",
        message: "Remote unknown command",
      })
      .use(async (ctx, proceed) => {
        middlewareTrace.push(`before:${String(ctx.chatId)}`);
        await proceed();
        middlewareTrace.push(`after:${String(ctx.chatId)}`);
      })
      .menuButton({
        id: "vip_panel",
        label: "VIP Panel",
        visibility: async (ctx) => (await ctx.state.get("vip")) === true,
        handler: async (ctx) => {
          await ctx.reply("Opened VIP panel remotely!");
        },
      })
      .command("greet", async (ctx) => {
        await ctx.state.set("lastGreet", ctx.args);
        const saved = await ctx.state.get("lastGreet");
        const sentId = await ctx.reply(`Hello ${String(saved)}!`);
        if (sentId !== null) {
          await ctx.editMessage(sentId, `Edited hello ${String(saved)}!`);
        }
        await ctx.replyFile(
          {
            buffer: Buffer.from("remote-file-body", "utf-8"),
            filename: "note.txt",
            mimeType: "text/plain",
          },
          { caption: "Here is your file" }
        );
      })
      .command("promote", async (ctx) => {
        await ctx.state.set("vip", true);
        await ctx.refreshKeyboard("Keyboard refreshed!");
      })
      .command("wizard", async (ctx) => {
        const res = await ctx.ask("Enter a 4-digit PIN:", {
          timeoutMs: 5000,
          validate: (ans) =>
            /^\d{4}$/u.test((ans.text ?? "").trim())
              ? true
              : "Please enter exactly 4 digits.",
        });
        if (res.status === "answered" && res.matched) {
          await ctx.state.set("pin", res.text);
          await ctx.reply(`PIN saved: ${res.text ?? ""}`);
        }
      })
      .action("confirm", async (ctx) => {
        await ctx.answer(`Confirmed ${ctx.payload ?? ""}`);
        await ctx.clearButtons();
        await ctx.reply(`Action done: ${ctx.payload ?? ""}`);
      })
      .onMessage(async (ctx) => {
        await Promise.resolve();
        onMessageTexts.push(ctx.text);
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    try {
      expect(connected.isConnected()).toBe(true);
      expect(connected.sessionId()).toBeTruthy();

      // 1. beforeRegister block
      const blockedUser = makeUser(999, "Blocked");
      pushText(mock, blockedUser, "/start");
      await waitFor(() =>
        getSentTexts(mock, 999).some((t) =>
          t.includes("Access denied remotely")
        )
      );

      // 2. beforeRegister allow + dynamic afterRegister
      const alice = makeUser(101, "Alice");
      pushText(mock, alice, "/start");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) =>
          t.includes("Welcome remotely, Alice!")
        )
      );

      // 3. Custom command with state, reply, edit, and replyFile
      pushText(mock, alice, "/greet World");
      await waitFor(() =>
        mock.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            c.body?.text === "Edited hello World!"
        )
      );
      await waitFor(() => mock.calls.some((c) => c.method === "sendDocument"));

      // 4. Dynamic menu button visibility via state + refreshKeyboard
      pushText(mock, alice, "/promote");
      await waitFor(() =>
        mock.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.text === "Keyboard refreshed!" &&
            JSON.stringify(c.body.reply_markup).includes("VIP Panel")
        )
      );

      pushText(mock, alice, "VIP Panel");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) =>
          t.includes("Opened VIP panel remotely!")
        )
      );

      // 5. Custom inline action callback with single answerCallbackQuery toast + clearButtons
      const cbData = encodeExtensionCallback("confirm", "ord-7");
      pushCallback(mock, alice, "cb-remote-1", cbData, 8888);
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) => t.includes("Action done: ord-7"))
      );
      const answerCalls = mock.calls.filter(
        (c) =>
          c.method === "answerCallbackQuery" &&
          c.body?.callback_query_id === "cb-remote-1"
      );
      expect(answerCalls).toHaveLength(1);
      expect(answerCalls[0]?.body?.text).toBe("Confirmed ord-7");
      expect(
        mock.calls.some(
          (c) =>
            c.method === "editMessageReplyMarkup" && c.body?.message_id === 8888
        )
      ).toBe(true);

      // 6. Multi-step ctx.ask with validate + reprompt loop
      pushText(mock, alice, "/wizard");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) => t.includes("Enter a 4-digit PIN:"))
      );
      pushText(mock, alice, "abc");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) =>
          t.includes("Please enter exactly 4 digits.")
        )
      );
      pushText(mock, alice, "4242");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) => t.includes("PIN saved: 4242"))
      );

      // 7. Unknown command stage + onMessage
      pushText(mock, alice, "/nope");
      await waitFor(() =>
        getSentTexts(mock, 101).some((t) =>
          t.includes("Remote unknown command")
        )
      );
      pushText(mock, alice, "just chatting");
      await waitFor(() => onMessageTexts.includes("just chatting"));

      expect(middlewareTrace.length).toBeGreaterThan(0);
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("supports client.attachBot() and cleanly restores vanilla hub behavior after disconnect()", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const client = createClient({
      mode: "hub",
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      dataDir: dir,
      autoSpawnDaemon: false,
      fallbackToDirect: false,
      loadDotEnv: false,
    });

    const def = defineBot()
      .registration({ mode: "open" })
      .command("customping", async (ctx) => {
        await ctx.reply("remote-pong");
      });

    const attached = await client.attachBot(def, { reconnect: false });

    try {
      const bob = makeUser(202, "Bob");
      pushText(mock, bob, "/start");
      await waitFor(() => getSentTexts(mock, 202).length >= 1);

      pushText(mock, bob, "/customping");
      await waitFor(() =>
        getSentTexts(mock, 202).some((t) => t.includes("remote-pong"))
      );

      await attached.disconnect();
      expect(attached.isConnected()).toBe(false);
      expect(attached.sessionId()).toBeNull();

      // After disconnect, /customping should fall back to default hub unknown-command message
      const beforeCount = getSentTexts(mock, 202).length;
      pushText(mock, bob, "/customping");
      await waitFor(() => getSentTexts(mock, 202).length > beforeCount);
      const latest = getSentTexts(mock, 202).at(-1) ?? "";
      expect(latest).not.toContain("remote-pong");
      expect(latest).toContain("/customping");
    } finally {
      await attached.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("returns HTTP 409 Conflict when attaching a remote bot to a hub with a static bot extension", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const config = resolveConfig(
      {
        botToken: mock.botToken,
        apiBaseUrl: mock.baseUrl,
        dataDir: dir,
        hubPort: 49_201,
        loadDotEnv: false,
      },
      { requireAuth: true }
    );
    const hub = await startHubDaemon({
      config,
      listenPort: 0,
      extension: defineBot().registration({ mode: "open" }),
    });

    try {
      const remoteBot = createBot({ dataDir: dir, loadDotEnv: false }).command(
        "hi",
        async (ctx) => {
          await ctx.reply("hi");
        }
      );

      await expect(
        remoteBot.connect({
          hubUrl: hub.hubUrl,
          hubSecret: hub.hubSecret,
          reconnect: false,
        })
      ).rejects.toThrow(/static in-process extension/iu);
    } finally {
      await hub.close();
      await mock.close();
    }
  });

  it("auto-reconnects after a stream interruption and resumes handling commands", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    let disconnectCount = 0;
    let reconnectCount = 0;

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .command("echo", async (ctx) => {
        await ctx.reply(`echo:${ctx.args}`);
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: true,
      reconnectBaseDelayMs: 50,
      reconnectMaxDelayMs: 100,
      onDisconnect: () => {
        disconnectCount += 1;
      },
      onReconnect: () => {
        reconnectCount += 1;
      },
    });

    try {
      const firstSession = connected.sessionId();
      expect(firstSession).toBeTruthy();

      // Force-detach the active session from the server side to simulate stream drop
      const res = await fetch(
        `${hub.hubUrl}/v1/bot/extension/${encodeURIComponent(firstSession ?? "")}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${hub.hubSecret}` },
        }
      );
      expect(res.ok).toBe(true);

      await waitFor(() => reconnectCount >= 1 && connected.isConnected(), 5000);
      expect(disconnectCount).toBeGreaterThanOrEqual(1);
      expect(connected.sessionId()).not.toBe(firstSession);

      const user = makeUser(303, "Charlie");
      pushText(mock, user, "/start");
      await waitFor(() => getSentTexts(mock, 303).length >= 1);

      pushText(mock, user, "/echo after-reconnect");
      await waitFor(() =>
        getSentTexts(mock, 303).some((t) => t.includes("echo:after-reconnect"))
      );
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("returns HTTP 400 VALIDATION_ERROR on invalid JSON bodies for /v1/bot/reply and /v1/bot/extension", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    try {
      const replyRes = await fetch(`${hub.hubUrl}/v1/bot/reply`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${hub.hubSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ chatId: "not-a-number" }),
      });
      expect(replyRes.status).toBe(400);
      const replyJson: unknown = await replyRes.json();
      expect(replyJson).toMatchObject({
        error: { code: "VALIDATION_ERROR" },
      });

      const extRes = await fetch(`${hub.hubUrl}/v1/bot/extension`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${hub.hubSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ commands: "invalid" }),
      });
      expect(extRes.status).toBe(400);
      const extJson: unknown = await extRes.json();
      expect(extJson).toMatchObject({
        error: { code: "VALIDATION_ERROR" },
      });
    } finally {
      await hub.close();
      await mock.close();
    }
  });

  it("runs multi-step ctx.ask + ctx.state in remote beforeRegister and fails closed if remote disconnects mid-hook", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({
        mode: "open",
        beforeRegister: async (ctx) => {
          const ans = await ctx.ask("What is your team name?", {
            timeoutMs: 5000,
          });
          if (ans.status !== "answered" || ans.text === null) {
            return { action: "deny", message: "Onboarding incomplete" };
          }
          await ctx.state.set("team", ans.text.trim());
          return { action: "allow" };
        },
      })
      .command("team", async (ctx) => {
        const team = await ctx.state.get("team");
        await ctx.reply(`Your team: ${String(team)}`);
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    try {
      // 1. Successful pre-registration multi-step ask + state
      const dana = makeUser(401, "Dana");
      pushText(mock, dana, "/start");
      await waitFor(() =>
        getSentTexts(mock, 401).some((t) =>
          t.includes("What is your team name?")
        )
      );
      pushText(mock, dana, "Platform");
      await waitFor(async () => {
        const list = await connected.client.listReceivers();
        return list.some((r) => r.userId === 401);
      });
      pushText(mock, dana, "/team");
      await waitFor(() =>
        getSentTexts(mock, 401).some((t) => t.includes("Your team: Platform"))
      );

      // 2. Remote disconnect mid-beforeRegister must fail closed (user NOT registered)
      const eve = makeUser(402, "Eve");
      pushText(mock, eve, "/start");
      await waitFor(() =>
        getSentTexts(mock, 402).some((t) =>
          t.includes("What is your team name?")
        )
      );
      await connected.disconnect();
      await delay(100);

      const receivers = await connected.client.listReceivers();
      expect(receivers.some((r) => r.userId === 402)).toBe(false);
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("answers callback query once via hub safety net when remote action handler skips ctx.answer()", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .action("silent_action", async (ctx) => {
        await ctx.reply("Handled silently");
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    try {
      const frank = makeUser(501, "Frank");
      pushText(mock, frank, "/start");
      await waitFor(() => getSentTexts(mock, 501).length >= 1);

      const cbData = encodeExtensionCallback("silent_action", "p1");
      pushCallback(mock, frank, "cb-silent-1", cbData, 7777);
      await waitFor(() =>
        getSentTexts(mock, 501).some((t) => t.includes("Handled silently"))
      );
      await waitFor(() =>
        mock.calls.some(
          (c) =>
            c.method === "answerCallbackQuery" &&
            c.body?.callback_query_id === "cb-silent-1"
        )
      );

      const answers = mock.calls.filter(
        (c) =>
          c.method === "answerCallbackQuery" &&
          c.body?.callback_query_id === "cb-silent-1"
      );
      expect(answers).toHaveLength(1);
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("propagates cancel-previous abort over SSE and cancels the first remote handler's ctx.ask()", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    let firstAborted = false;
    let firstAskStatus: string | null = null;

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .command("first", { concurrency: "cancel-previous" }, async (ctx) => {
        ctx.signal.addEventListener("abort", () => {
          firstAborted = true;
        });
        const res = await ctx.ask("Waiting on first...", { timeoutMs: 10_000 });
        firstAskStatus = res.status;
      })
      .command("second", { concurrency: "cancel-previous" }, async (ctx) => {
        await ctx.reply("Second took over!");
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    try {
      const grace = makeUser(601, "Grace");
      pushText(mock, grace, "/start");
      await waitFor(() => getSentTexts(mock, 601).length >= 1);

      pushText(mock, grace, "/first");
      await waitFor(() =>
        getSentTexts(mock, 601).some((t) => t.includes("Waiting on first..."))
      );

      pushText(mock, grace, "/second");
      await waitFor(() =>
        getSentTexts(mock, 601).some((t) => t.includes("Second took over!"))
      );
      await waitFor(() => firstAborted && firstAskStatus !== null);

      expect(firstAborted).toBe(true);
      expect(firstAskStatus).toBe("cancelled");
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("throws HUB_UNAVAILABLE when calling attachBot() on a direct-mode client", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    try {
      const directClient = createClient({
        mode: "direct",
        botToken: mock.botToken,
        apiBaseUrl: mock.baseUrl,
        dataDir: dir,
        loadDotEnv: false,
      });

      await expect(
        directClient.attachBot(defineBot().registration({ mode: "open" }))
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
    } finally {
      await mock.close();
    }
  });

  it("resets active state when bot.connect({ signal }) aborts so reconnecting succeeds", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .command("ok", async (ctx) => {
        await ctx.reply("still-works");
      });

    const ac = new AbortController();
    const first = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      signal: ac.signal,
      reconnect: false,
    });

    let second: Awaited<ReturnType<typeof bot.connect>> | undefined;
    try {
      expect(first.isConnected()).toBe(true);
      ac.abort();
      await first.closed;
      expect(first.isConnected()).toBe(false);

      second = await bot.connect({
        hubUrl: hub.hubUrl,
        hubSecret: hub.hubSecret,
        reconnect: false,
      });
      expect(second.isConnected()).toBe(true);

      const heidi = makeUser(701, "Heidi");
      pushText(mock, heidi, "/start");
      await waitFor(() => getSentTexts(mock, 701).length >= 1);
      pushText(mock, heidi, "/ok");
      await waitFor(() =>
        getSentTexts(mock, 701).some((t) => t.includes("still-works"))
      );
    } finally {
      await second?.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("sends reply_markup: { remove_keyboard: true } on remote refreshKeyboard() when all buttons are hidden", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .keyboard({
        hideBuiltins: [
          "mute",
          "unmute",
          "status",
          "subscribers",
          "password",
          "leave",
        ],
      })
      .command("hidekb", async (ctx) => {
        await ctx.refreshKeyboard();
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    try {
      const ivan = makeUser(801, "Ivan");
      pushText(mock, ivan, "/start");
      await waitFor(() => getSentTexts(mock, 801).length >= 1);

      pushText(mock, ivan, "/hidekb");
      await waitFor(() =>
        mock.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === 801 &&
            c.body?.text === "✓" &&
            JSON.stringify(c.body?.reply_markup) ===
              JSON.stringify({ remove_keyboard: true })
        )
      );
    } finally {
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });

  it("handles remote-attached sensitive ctx.ask() without leaking secrets to Telegram, SQLite, or SSE and preserves Cancel button", async () => {
    const mock = await createMockTelegramServer();
    const dir = makeTempDir();
    const hub = await startVanillaHub(mock, dir);

    const validatedInputs: (string | null)[] = [];
    const capturedResults: {
      readonly text: string | null;
      readonly value: string | null;
      readonly source: string | null;
    }[] = [];

    const bot = createBot({ dataDir: dir, loadDotEnv: false })
      .registration({ mode: "open" })
      .command("token", async (ctx) => {
        const res = await ctx.ask("Enter remote secret:", {
          sensitive: true,
          buttons: [{ label: "Cancel", value: "cancel" }],
          timeoutMs: 5000,
          validate: (ans) => {
            validatedInputs.push(ans.text);
            if (ans.source === "button") {
              return true;
            }
            return (ans.text ?? "").startsWith("tok-")
              ? true
              : "Token must start with tok-.";
          },
        });
        capturedResults.push({
          text: res.text,
          value: res.value,
          source: res.source,
        });
        await ctx.reply("Remote secret flow done");
      });

    const connected = await bot.connect({
      hubUrl: hub.hubUrl,
      hubSecret: hub.hubSecret,
      reconnect: false,
    });

    const sseAbort = new AbortController();
    const sseChunks: string[] = [];
    const sseRes = await fetch(`${hub.hubUrl}/v1/events`, {
      headers: { authorization: `Bearer ${hub.hubSecret}` },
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
      const judy = makeUser(802, "Judy");
      pushText(mock, judy, "/start");
      await waitFor(() => getSentTexts(mock, 802).length >= 1);

      const badSecret = "wrong-token-value";
      const realSecret = "tok-remote-ultra-secret-777";

      pushText(mock, judy, "/token");
      await waitFor(() =>
        getSentTexts(mock, 802).some((t) => t.includes("Enter remote secret:"))
      );

      const badMsgId = pushText(mock, judy, badSecret);
      await waitFor(() =>
        getSentTexts(mock, 802).some((t) =>
          t.includes("Token must start with tok-.")
        )
      );

      const realMsgId = pushText(mock, judy, realSecret);
      await waitFor(() =>
        getSentTexts(mock, 802).some((t) =>
          t.includes("Remote secret flow done")
        )
      );
      await waitFor(
        () =>
          mock.calls.filter(
            (c) =>
              c.method === "editMessageText" &&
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

      // Both user secret messages were deleted on Telegram
      const deletedIds = mock.calls
        .filter((c) => c.method === "deleteMessage")
        .map((c) => c.body?.message_id);
      expect(deletedIds).toContain(badMsgId);
      expect(deletedIds).toContain(realMsgId);

      // Edited prompt messages use masked footer and never contain secrets
      const editCalls = mock.calls.filter(
        (c) => c.method === "editMessageText"
      );
      const editsJson = JSON.stringify(editCalls);
      expect(editsJson).toContain(TG_PROMPT_FOOTERS.answeredSensitive);
      expect(editsJson).not.toContain(badSecret);
      expect(editsJson).not.toContain(realSecret);

      // SQLite prompts and messages tables do not contain secrets
      const promptsJson = JSON.stringify(
        hub.repos.listPrompts({ chatId: 802 })
      );
      const messagesJson = JSON.stringify(
        hub.repos.listMessages({ chatId: 802 })
      );
      expect(promptsJson).toContain("[redacted]");
      expect(promptsJson).not.toContain(badSecret);
      expect(promptsJson).not.toContain(realSecret);
      expect(messagesJson).not.toContain(badSecret);
      expect(messagesJson).not.toContain(realSecret);

      // SSE events do not contain secrets
      await waitFor(() => sseChunks.join("").includes("prompt.updated"));
      const ssePayload = sseChunks.join("");
      expect(ssePayload).not.toContain(badSecret);
      expect(ssePayload).not.toContain(realSecret);

      // Inline Cancel button still works on sensitive prompt over remote bridge
      const beforeSecondDone = getSentTexts(mock, 802).filter((t) =>
        t.includes("Remote secret flow done")
      ).length;
      pushText(mock, judy, "/token");
      await waitFor(
        () =>
          hub.repos.listPrompts({ chatId: 802, status: "pending" }).length === 1
      );
      const [pending] = hub.repos.listPrompts({
        chatId: 802,
        status: "pending",
      });
      if (pending === undefined) {
        throw new Error("Expected pending remote sensitive prompt");
      }
      pushCallback(
        mock,
        judy,
        "cb-remote-sensitive-cancel",
        encodeCallbackData(pending.shortId, 0),
        pending.telegramMessageId ?? 9001
      );
      await waitFor(
        () =>
          getSentTexts(mock, 802).filter((t) =>
            t.includes("Remote secret flow done")
          ).length > beforeSecondDone
      );
      expect(capturedResults[1]).toEqual({
        text: "Cancel",
        value: "cancel",
        source: "button",
      });
    } finally {
      sseAbort.abort();
      await sseDone;
      await connected.disconnect();
      await hub.close();
      await mock.close();
    }
  });
});
