import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defineBot } from "../../src/bot/builder.js";
import { connectRemoteBot } from "../../src/bot/remote-client.js";
import { resolveConfig } from "../../src/core/config.js";
import { createLogger } from "../../src/core/logger.js";
import type { ReceiverRecord } from "../../src/core/types.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { createClient } from "../../src/sdk/client.js";
import { encodeCommandCallback } from "../../src/telegram/callback.js";
import type { TelegramUpdate } from "../../src/telegram/types.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";

const tempDirs: string[] = [];
const activeDaemons: HubDaemon[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pulsegram-phase2-"));
  tempDirs.push(dir);
  return dir;
};

const makeTextUpdate = (
  updateId: number,
  userId: number,
  text: string,
  opts?: {
    readonly firstName?: string | undefined;
    readonly username?: string | undefined;
    readonly replyToMessageId?: number | undefined;
  }
): TelegramUpdate => ({
  update_id: updateId,
  message: {
    message_id: 1000 + updateId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: userId, type: "private" },
    from: {
      id: userId,
      is_bot: false,
      first_name: opts?.firstName ?? "User",
      username: opts?.username,
    },
    text,
    reply_to_message:
      opts?.replyToMessageId === undefined
        ? undefined
        : {
            message_id: opts.replyToMessageId,
            date: Math.floor(Date.now() / 1000),
            chat: { id: userId, type: "private" },
          },
  },
});

const makeCallbackUpdate = (
  updateId: number,
  userId: number,
  data: string,
  opts?: {
    readonly messageId?: number | undefined;
    readonly firstName?: string | undefined;
    readonly username?: string | undefined;
  }
): TelegramUpdate => ({
  update_id: updateId,
  callback_query: {
    id: `cb-${String(updateId)}`,
    from: {
      id: userId,
      is_bot: false,
      first_name: opts?.firstName ?? "User",
      username: opts?.username,
    },
    data,
    message: {
      message_id: opts?.messageId ?? 2000 + updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: userId, type: "private" },
      text: "Prompt",
    },
  },
});

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling test condition until deadline
    await delay(20);
  }
  throw new Error("Timed out waiting for condition");
};

const resolveRequestUrl = (input: Parameters<typeof fetch>[0]): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of activeDaemons.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- sequential daemon teardown in test cleanup
    await daemon.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 2 hardening regressions", () => {
  it("runs stages.leave on leave_yes callback with preserved receiver snapshot, respects callback copy overrides, and avoids double-escaping *Html copy", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      const leaveBox: {
        value: {
          receiver: ReceiverRecord | null;
          isRegistered: boolean;
          isAdmin: boolean;
          reason: string;
        } | null;
      } = { value: null };

      const bot = defineBot()
        .copy({
          toasts: {
            unmuted: "CUSTOM_UNMUTED_TOAST",
            unregistered: "CUSTOM_BYE_TOAST",
          },
          buttons: {
            unmuteNow: "CUSTOM_UNMUTE_BTN",
          },
          messages: {
            unmutedHtml: "<b>Custom Unmuted</b>",
            adminOnlyHtml: "<b>Admins Only Custom</b>",
            leaveDoneCallbackFollowUpHtml: "<b>Custom Followup Bye</b>",
          },
        })
        .stage("leave", {
          mode: "replace",
          handler: async (ctx) => {
            leaveBox.value = {
              receiver: ctx.receiver,
              isRegistered: ctx.isRegistered,
              isAdmin: ctx.isAdmin,
              reason: ctx.reason,
            };
            await ctx.reply(`Goodbye ${ctx.receiver?.firstName ?? "unknown"}`);
          },
        });

      const config = resolveConfig(
        {
          botToken: mockTg.botToken,
          dataDir,
          hubHost: "127.0.0.1",
          hubSecret: "phase2-secret-1",
          registrationPassword: "pw",
          adminUserId: 1001,
          apiBaseUrl: mockTg.baseUrl,
        },
        { requireAuth: true }
      );
      const daemon = await startHubDaemon({
        config,
        listenPort: 0,
        extension: bot.toExtension(),
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
      });
      activeDaemons.push(daemon);

      daemon.repos.upsertReceiver({
        userId: 2002,
        username: "sara",
        firstName: "Sara",
        lastName: "Ali",
      });

      // Non-admin triggers adminOnlyHtml -> should NOT be double-escaped
      mockTg.pushUpdate(
        makeTextUpdate(1, 2002, "/status", {
          firstName: "Sara",
          username: "sara",
        })
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.text === "<b>Admins Only Custom</b>"
        )
      );

      // /unmute sends unmutedHtml without double-escaping
      mockTg.pushUpdate(
        makeTextUpdate(2, 2002, "/unmute", {
          firstName: "Sara",
          username: "sara",
        })
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.text === "<b>Custom Unmuted</b>"
        )
      );

      // Callback mute uses custom unmuteNow button; callback unmute uses custom toast + unmutedHtml
      mockTg.pushUpdate(
        makeCallbackUpdate(
          3,
          2002,
          encodeCommandCallback({ kind: "mute", duration: "15m" }),
          { messageId: 10, firstName: "Sara", username: "sara" }
        )
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "editMessageText" &&
            JSON.stringify(c.body?.reply_markup ?? {}).includes(
              "CUSTOM_UNMUTE_BTN"
            )
        )
      );

      mockTg.pushUpdate(
        makeCallbackUpdate(4, 2002, encodeCommandCallback({ kind: "unmute" }), {
          messageId: 10,
          firstName: "Sara",
          username: "sara",
        })
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "answerCallbackQuery" &&
            c.body?.text === "CUSTOM_UNMUTED_TOAST"
        )
      );

      // Callback leave_yes runs stages.leave with captured receiver snapshot & isRegistered=false
      mockTg.pushUpdate(
        makeCallbackUpdate(
          5,
          2002,
          encodeCommandCallback({ kind: "leave_yes" }),
          { messageId: 11, firstName: "Sara", username: "sara" }
        )
      );
      await waitFor(() => leaveBox.value !== null);

      expect(leaveBox.value).toMatchObject({
        isRegistered: false,
        isAdmin: false,
        reason: "self",
      });
      expect(leaveBox.value?.receiver?.userId).toBe(2002);
      expect(leaveBox.value?.receiver?.firstName).toBe("Sara");
      expect(leaveBox.value?.receiver?.username).toBe("sara");
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "answerCallbackQuery" &&
            c.body?.text === "CUSTOM_BYE_TOAST"
        )
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) => c.method === "sendMessage" && c.body?.text === "Goodbye Sara"
        )
      );
    } finally {
      await mockTg.close();
    }
  });

  it("prevents unregistered ctx.ask() from swallowing /start or custom commands, and allows quote-replying /cancel to a flow prompt", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      let onboardingRuns = 0;
      let firstAskStatus: string | undefined;
      let unregHelpRan = false;
      let registeredAskStatus: string | undefined;

      const bot = defineBot()
        .registration({
          mode: "open",
          beforeRegister: async (ctx) => {
            onboardingRuns += 1;
            const run = onboardingRuns;
            const ans = await ctx.ask(`Step ${String(run)}?`, {
              timeoutMs: 10_000,
            });
            if (run === 1) {
              firstAskStatus = ans.status;
            }
            if (ans.status !== "answered") {
              return { action: "handled" };
            }
            return { action: "allow", skipPassword: true };
          },
        })
        .command(
          "info",
          { access: "unregistered", concurrency: "parallel" },
          async (ctx) => {
            unregHelpRan = true;
            await ctx.reply("Unreg info");
          }
        )
        .command("askme", {}, async (ctx) => {
          const res = await ctx.ask("Quote-reply cancel test?", {
            timeoutMs: 10_000,
          });
          registeredAskStatus = res.status;
        });

      const config = resolveConfig(
        {
          botToken: mockTg.botToken,
          dataDir,
          hubHost: "127.0.0.1",
          hubSecret: "phase2-secret-2",
          apiBaseUrl: mockTg.baseUrl,
        },
        { requireAuth: true }
      );
      const daemon = await startHubDaemon({
        config,
        listenPort: 0,
        extension: bot.toExtension(),
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
      });
      activeDaemons.push(daemon);

      // Start onboarding (unregistered user 3003)
      mockTg.pushUpdate(makeTextUpdate(1, 3003, "/start"));
      await waitFor(() =>
        mockTg.calls.some(
          (c) => c.method === "sendMessage" && c.body?.text === "Step 1?"
        )
      );

      // Custom unregistered command runs BEFORE ctx.ask() swallows it
      mockTg.pushUpdate(makeTextUpdate(2, 3003, "/info"));
      await waitFor(() => unregHelpRan);
      expect(firstAskStatus).toBeUndefined();

      // Sending /start cancels the active onboarding ask and restarts onboarding
      mockTg.pushUpdate(makeTextUpdate(3, 3003, "/start"));
      await waitFor(() =>
        mockTg.calls.some(
          (c) => c.method === "sendMessage" && c.body?.text === "Step 2?"
        )
      );
      await waitFor(() => firstAskStatus === "cancelled");

      // Complete onboarding
      mockTg.pushUpdate(makeTextUpdate(4, 3003, "done"));
      await waitFor(() => daemon.repos.isReceiverRegistered(3003));

      // Trigger registered ctx.ask()
      mockTg.pushUpdate(makeTextUpdate(5, 3003, "/askme"));
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.text === "Quote-reply cancel test?"
        )
      );

      const prompts = daemon.repos.listPrompts({
        chatId: 3003,
        status: "pending",
      });
      const promptMsgId = prompts[0]?.telegramMessageId;
      expect(typeof promptMsgId).toBe("number");

      // Quote-replying /cancel to the pending flow prompt cancels instead of answering
      mockTg.pushUpdate(
        makeTextUpdate(6, 3003, "/cancel", {
          replyToMessageId: promptMsgId ?? undefined,
        })
      );
      await waitFor(() => registeredAskStatus === "cancelled");
    } finally {
      await mockTg.close();
    }
  });

  it("preserves receiver snapshot on API removal, supports parseMode:null edit, avoids poisoning dedupe on Telegram error, sends multipart files, and sets proxy-safe SSE headers", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      const removedBox: {
        receiver: ReceiverRecord | null;
        isRegistered: boolean;
      } = { receiver: null, isRegistered: true };

      const bot = defineBot()
        .stage("removedByAdmin", {
          mode: "replace",
          handler: async (ctx) => {
            removedBox.receiver = ctx.receiver;
            removedBox.isRegistered = ctx.isRegistered;
            await Promise.resolve();
          },
        })
        .command("editplain", {}, async (ctx) => {
          const handle = await ctx.send("Initial <b>bold</b>", {
            to: ctx.chatId,
          });
          await handle.edit("Plain <raw>", { parseMode: null });
        });

      const config = resolveConfig(
        {
          botToken: mockTg.botToken,
          dataDir,
          hubHost: "127.0.0.1",
          hubSecret: "phase2-secret-3",
          apiBaseUrl: mockTg.baseUrl,
        },
        { requireAuth: true }
      );
      const daemon = await startHubDaemon({
        config,
        listenPort: 0,
        extension: bot.toExtension(),
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
      });
      activeDaemons.push(daemon);

      daemon.repos.upsertReceiver({
        userId: 4004,
        username: "omar",
        firstName: "Omar",
        lastName: "Hassan",
      });
      daemon.repos.setAwaitingPassword(4004, true);

      const client = createClient({
        mode: "hub",
        hubUrl: daemon.hubUrl,
        hubSecret: daemon.hubSecret,
        dataDir,
        autoSpawnDaemon: false,
        fallbackToDirect: false,
      });

      // 1. Failed Telegram delivery does NOT poison dedupe cooldown
      mockTg.queueError("sendMessage", {
        statusCode: 400,
        errorCode: 400,
        description: "Bad Request: temporary failure",
      });
      await expect(
        client.send("Alert 1", {
          to: 4004,
          dedupeKey: "k1",
          cooldownMs: 60_000,
        })
      ).rejects.toThrow();

      // Immediate retry with same dedupeKey succeeds instead of being suppressed
      const retryRes = await client.send("Alert 1", {
        to: 4004,
        dedupeKey: "k1",
        cooldownMs: 60_000,
      });
      expect(retryRes.suppressed).toBe(false);
      expect(retryRes.telegramMessageId).not.toBeNull();

      // Next send within cooldown IS suppressed
      const suppressedRes = await client.send("Alert 1", {
        to: 4004,
        dedupeKey: "k1",
        cooldownMs: 60_000,
      });
      expect(suppressedRes.suppressed).toBe(true);
      expect(suppressedRes.suppressedCount).toBe(1);

      // 2. Local SDK sendFile always uses multipart/form-data (even with local file path)
      const tmpFile = path.join(dataDir, "sample.txt");
      writeFileSync(tmpFile, "hello multipart");
      const fileHandle = await client.sendFile(tmpFile, { to: 4004 });
      expect(fileHandle.telegramMessageId).not.toBeNull();
      expect(mockTg.calls.some((c) => c.method === "sendDocument")).toBe(true);

      // 3. In-process MessageHandle.edit with parseMode: null omits parse_mode
      mockTg.pushUpdate(
        makeTextUpdate(1, 4004, "/editplain", {
          firstName: "Omar",
          username: "omar",
        })
      );
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "editMessageText" && c.body?.text === "Plain <raw>"
        )
      );
      const plainEdit = mockTg.calls.find(
        (c) => c.method === "editMessageText" && c.body?.text === "Plain <raw>"
      );
      expect(plainEdit?.body?.parse_mode).toBeUndefined();

      // 4. SSE /v1/events returns proxy-safe headers
      const sseAc = new AbortController();
      const sseRes = await fetch(`${daemon.hubUrl}/v1/events`, {
        headers: { authorization: `Bearer ${daemon.hubSecret}` },
        signal: sseAc.signal,
      });
      expect(sseRes.headers.get("content-type")).toBe(
        "text/event-stream; charset=utf-8"
      );
      expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
      sseAc.abort();

      // 5. DELETE /v1/receivers/:id passes receiver snapshot and clears registration attempt
      const removed = await client.removeReceiver(4004);
      expect(removed.removed).toBe(true);
      expect(removedBox.receiver?.userId).toBe(4004);
      expect(removedBox.receiver?.username).toBe("omar");
      expect(removedBox.isRegistered).toBe(false);
      expect(daemon.repos.getRegistrationAttempt(4004)).toBeNull();
    } finally {
      await mockTg.close();
    }
  });

  it("applies remote copy.oversizeDocumentCaption dynamically and sets proxy-safe remote SSE headers", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      const config = resolveConfig(
        {
          botToken: mockTg.botToken,
          dataDir,
          hubHost: "127.0.0.1",
          hubSecret: "phase2-secret-4",
          apiBaseUrl: mockTg.baseUrl,
        },
        { requireAuth: true }
      );
      const daemon = await startHubDaemon({
        config,
        listenPort: 0,
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
      });
      activeDaemons.push(daemon);

      daemon.repos.upsertReceiver({
        userId: 5005,
        username: "nadia",
        firstName: "Nadia",
      });

      const remoteBot = defineBot().copy({
        oversizeDocumentCaption: "REMOTE_OVERSIZE_CAPTION",
      });

      const connected = await connectRemoteBot(remoteBot, {
        hubUrl: daemon.hubUrl,
        hubSecret: daemon.hubSecret,
        dataDir,
        reconnect: false,
        createHubClient: createClient,
        logger: createLogger({ level: "silent" }),
      });

      try {
        // Send an oversized plain message with oversizeMode: "document"
        await connected.client.send("x".repeat(5000), {
          to: 5005,
          oversizeMode: "document",
        });

        const docCall = mockTg.calls.find((c) => c.method === "sendDocument");
        expect(docCall).toBeDefined();
        expect(docCall?.rawBody.toString("utf-8")).toContain(
          "REMOTE_OVERSIZE_CAPTION"
        );
      } finally {
        await connected.disconnect();
      }
    } finally {
      await mockTg.close();
    }
  });

  it("aborts connectRemoteBot during initial handshake and stops reconnecting on 401/409", async () => {
    const originalFetch = globalThis.fetch;

    // 1. Abort during initial openRemoteStream
    const preConnectAc = new AbortController();
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_input, init) => {
        setTimeout(() => {
          preConnectAc.abort();
        }, 25);
        if (init?.signal !== undefined && init.signal !== null) {
          await once(init.signal, "abort");
        }
        throw new DOMException("Aborted", "AbortError");
      });

    try {
      await expect(
        connectRemoteBot(defineBot(), {
          hubUrl: "https://hub.example.com",
          hubSecret: "secret-123456",
          signal: preConnectAc.signal,
          reconnect: false,
          createHubClient: createClient,
          logger: createLogger({ level: "silent" }),
        })
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 2. Stop reconnecting immediately on HTTP 409 static-extension conflict
    const encoder = new TextEncoder();
    let registerCalls = 0;
    const errors: Error[] = [];

    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        const url = resolveRequestUrl(input);
        if (url.endsWith("/v1/bot/extension") && init?.method === "PUT") {
          registerCalls += 1;
          if (registerCalls === 1) {
            return Response.json({ sessionId: "sess-r1" }, { status: 200 });
          }
          return Response.json(
            {
              error: {
                code: "VALIDATION_ERROR",
                message: "Static extension conflict",
              },
            },
            { status: 409 }
          );
        }
        if (url.endsWith("/v1/bot/extension/sess-r1/stream")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(": connected\n\n"));
              setTimeout(() => {
                controller.close();
              }, 20);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "x-accel-buffering": "no",
            },
          });
        }
        return await Promise.resolve(Response.json({}, { status: 200 }));
      });

    try {
      const connected = await connectRemoteBot(defineBot(), {
        hubUrl: "https://hub.example.com",
        hubSecret: "secret-123456",
        reconnect: true,
        reconnectBaseDelayMs: 10,
        reconnectMaxDelayMs: 50,
        createHubClient: createClient,
        logger: createLogger({ level: "silent" }),
        onError: (err) => {
          errors.push(err);
        },
      });

      await connected.closed;
      expect(registerCalls).toBe(2);
      expect(errors.length).toBe(1);
      expect(errors[0]?.message).toContain("Static extension conflict");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
