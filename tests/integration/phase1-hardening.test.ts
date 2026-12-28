import { once } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defineBot } from "../../src/bot/builder.js";
import { connectRemoteBot } from "../../src/bot/remote-client.js";
import { serializeBotManifest } from "../../src/bot/remote-protocol.js";
import { createLogger } from "../../src/core/logger.js";
import { createRemoteExtensionBridge } from "../../src/hub/remote-bridge.js";
import type { UpdateRouter } from "../../src/hub/router.js";
import { createClient } from "../../src/sdk/client.js";
import { TelegramClient } from "../../src/telegram/client.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";

const resolveRequestUrl = (input: Parameters<typeof fetch>[0]): string => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Phase 1 hardening regressions", () => {
  it("restores vanilla hub router when session B supersedes A and fails to attach SSE stream", async () => {
    vi.useFakeTimers();
    const mockTg = await createMockTelegramServer();
    try {
      const setExtensionCalls: unknown[] = [];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal router stub for bridge unit test
      const routerStub = {
        setExtension: (ext: unknown) => {
          setExtensionCalls.push(ext);
        },
      } as unknown as UpdateRouter;

      const telegram = new TelegramClient({
        botToken: mockTg.botToken,
        apiBaseUrl: mockTg.baseUrl,
      });
      const bridge = createRemoteExtensionBridge({
        getRouter: () => routerStub,
        telegram,
        logger: createLogger({ level: "silent" }),
      });

      const manifest = serializeBotManifest(
        defineBot()
          .command("remote", {}, () => {
            // No-op handler
          })
          .toExtension()
      );
      // Session A registers
      bridge.registerSession(manifest);
      // Session B supersedes session A (tears down A with restoreRouter = false)
      bridge.registerSession(manifest);
      // Session B never attaches its SSE stream -> connectTimer fires at 15s
      await vi.advanceTimersByTimeAsync(15_100);

      // Should restore router back to undefined (vanilla hub)
      expect(setExtensionCalls.length).toBeGreaterThanOrEqual(1);
      expect(setExtensionCalls.at(-1)).toBeUndefined();

      bridge.close();
    } finally {
      await mockTg.close();
    }
  });

  it("uses chunked /start + /wait loop for remote ctx.ask() and handles abort cleanly", async () => {
    const encoder = new TextEncoder();
    const fetchCalls: string[] = [];
    let streamController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    let waitCount = 0;
    let finalizeCalled = false;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        const url = resolveRequestUrl(input);
        fetchCalls.push(`${init?.method ?? "GET"} ${url}`);

        if (url.endsWith("/v1/bot/extension") && init?.method === "PUT") {
          return Response.json({ sessionId: "sess-1" }, { status: 200 });
        }
        if (url.endsWith("/v1/bot/extension/sess-1/stream")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(encoder.encode(": connected\n\n"));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.endsWith("/v1/bot/flows/start")) {
          return Response.json(
            { prompt: { id: "p-1", telegramMessageId: 55 } },
            { status: 200 }
          );
        }
        if (url.endsWith("/v1/bot/flows/p-1/wait")) {
          waitCount += 1;
          if (waitCount < 2) {
            return Response.json({ status: "chunk_timeout" }, { status: 200 });
          }
          return Response.json(
            {
              status: "settled",
              result: {
                status: "answered",
                promptId: "p-1",
                telegramMessageId: 55,
                matched: true,
                text: "hello",
                value: "hello",
                source: "reply",
                answerMessageId: 56,
                answeredAt: Date.now(),
              },
            },
            { status: 200 }
          );
        }
        if (url.endsWith("/v1/bot/flows/p-1/finalize")) {
          finalizeCalled = true;
          return Response.json(
            {
              result: {
                status: "cancelled",
                promptId: "p-1",
                telegramMessageId: 55,
                matched: false,
                text: null,
                value: null,
                source: null,
                answerMessageId: null,
                answeredAt: null,
              },
            },
            { status: 200 }
          );
        }
        if (url.includes("/invocations/") && url.endsWith("/result")) {
          return Response.json({ ok: true }, { status: 200 });
        }
        if (
          url.endsWith("/v1/bot/extension/sess-1") &&
          init?.method === "DELETE"
        ) {
          return Response.json({ detached: true }, { status: 200 });
        }
        return await Promise.resolve(Response.json({}, { status: 200 }));
      });

    try {
      let capturedResult: { status: string; value: string | null } | undefined;
      let abortedResult: { status: string } | undefined;
      const done = new EventTarget();
      const abortCtrl = new AbortController();

      const bot = defineBot().command("test", {}, async (ctx) => {
        capturedResult = await ctx.ask("Chunked?", { timeoutMs: 300_000 });
        abortCtrl.abort();
        abortedResult = await ctx.ask("Aborted?", {
          timeoutMs: 300_000,
          signal: abortCtrl.signal,
        });
        done.dispatchEvent(new Event("done"));
      });

      const connected = await connectRemoteBot(bot, {
        hubUrl: "https://hub.example.com",
        hubSecret: "secret-123456",
        reconnect: false,
        createHubClient: createClient,
        logger: createLogger({ level: "silent" }),
      });

      const invocation = {
        invocationId: "inv-1",
        sessionId: "sess-1",
        chatId: 123,
        user: { id: 123, is_bot: false, first_name: "U" },
        receiver: null,
        isRegistered: true,
        isAdmin: false,
        kind: "command.handler",
        command: "test",
        args: "",
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123, type: "private" },
        },
      };

      const donePromise = once(done, "done");

      streamController?.enqueue(
        encoder.encode(
          `event: bot.invocation\ndata: ${JSON.stringify(invocation)}\n\n`
        )
      );

      await donePromise;
      await connected.disconnect();

      expect(waitCount).toBe(2);
      expect(capturedResult?.status).toBe("answered");
      expect(capturedResult?.value).toBe("hello");
      expect(abortedResult?.status).toBe("cancelled");
      expect(fetchCalls.some((c) => c.endsWith("/v1/bot/flows/start"))).toBe(
        true
      );
      expect(fetchCalls.some((c) => c.endsWith("/v1/bot/flows/ask"))).toBe(
        false
      );
      expect(finalizeCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
