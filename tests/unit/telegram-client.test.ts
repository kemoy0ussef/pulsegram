import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { PulsegramError } from "../../src/core/errors.js";
import {
  TELEGRAM_MAX_UPLOAD_BYTES,
  TelegramClient,
} from "../../src/telegram/client.js";
import { isTelegramConflictError } from "../../src/telegram/errors.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";

let mockServer: MockTelegramServer;

beforeAll(async () => {
  mockServer = await createMockTelegramServer();
});

afterEach(() => {
  mockServer.reset();
});

afterAll(async () => {
  await mockServer.close();
});

const createTestClient = (sleepDelays?: number[]): TelegramClient =>
  new TelegramClient({
    botToken: mockServer.botToken,
    apiBaseUrl: mockServer.baseUrl,
    maxRetries: 3,
    retryBaseDelayMs: 5,
    sleep: async (ms) => {
      await Promise.resolve();
      sleepDelays?.push(ms);
    },
  });

describe("TelegramClient", () => {
  it("calls getMe and getUpdates against the mock Telegram API", async () => {
    const client = createTestClient();
    const me = await client.getMe();
    expect(me.username).toBe("pulsegram_test_bot");

    mockServer.pushUpdate({
      update_id: 501,
      message: {
        message_id: 10,
        date: 1_700_000_000,
        chat: { id: 42, type: "private" },
        from: { id: 42, is_bot: false, first_name: "Owner" },
        text: "hello",
      },
    });

    const updates = await client.getUpdates({ offset: 500, timeout: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.update_id).toBe(501);
  });

  it("retries 429 honoring retry_after and succeeds on the next attempt", async () => {
    const delays: number[] = [];
    const client = createTestClient(delays);

    mockServer.queueError("sendMessage", {
      statusCode: 429,
      errorCode: 429,
      description: "Too Many Requests: retry after 2",
      retryAfterSeconds: 2,
    });

    const sent = await client.sendMessage({ chatId: 42, text: "Alert!" });
    expect(sent).toHaveLength(1);
    expect(delays).toEqual([2000]);
    expect(
      mockServer.calls.filter((c) => c.method === "sendMessage")
    ).toHaveLength(2);
  });

  it("surfaces 409 Conflict immediately without retrying", async () => {
    const delays: number[] = [];
    const client = createTestClient(delays);

    mockServer.queueError("getUpdates", {
      statusCode: 409,
      errorCode: 409,
      description: "Conflict: terminated by other getUpdates request",
    });

    await expect(client.getUpdates({ offset: 1 })).rejects.toSatisfy(
      isTelegramConflictError
    );
    expect(delays).toHaveLength(0);
    expect(
      mockServer.calls.filter((c) => c.method === "getUpdates")
    ).toHaveLength(1);
  });

  it("falls back to plain text when Telegram rejects HTML entities", async () => {
    const client = createTestClient();

    mockServer.queueError("sendMessage", {
      statusCode: 400,
      errorCode: 400,
      description: "Bad Request: can't parse entities: Unsupported start tag",
    });

    const sent = await client.sendMessage({
      chatId: 42,
      text: "<b>broken <tag>",
      isPreformattedHtml: true,
      parseMode: "HTML",
    });

    expect(sent).toHaveLength(1);
    const sendCalls = mockServer.calls.filter(
      (c) => c.method === "sendMessage"
    );
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[0]?.body?.parse_mode).toBe("HTML");
    expect(sendCalls[1]?.body?.parse_mode).toBeUndefined();
    expect(sendCalls[1]?.body?.text).toBe("broken ");
  });

  it("chunks >4096 char messages cleanly and supports oversizeMode='document'", async () => {
    const client = createTestClient();
    const huge = "Line of monitoring output with <angle> & data.\n".repeat(120);

    const chunked = await client.sendMessage({ chatId: 42, text: huge });
    expect(chunked.length).toBeGreaterThan(1);

    mockServer.reset();
    const asDoc = await client.sendMessage({
      chatId: 42,
      text: huge,
      oversizeMode: "document",
      oversizeFilename: "logs.txt",
    });
    expect(asDoc).toHaveLength(1);
    const docCall = mockServer.calls.find((c) => c.method === "sendDocument");
    expect(docCall).toBeDefined();
    expect(docCall?.rawBody.toString("utf-8")).toContain('filename="logs.txt"');
  });

  it("uploads multipart files from disk & Buffer, enforces 50MB cap, and splits >1024 captions", async () => {
    const client = createTestClient();
    const ws = createTempWorkspace("pulsegram-upload-");
    try {
      const samplePath = path.join(ws.dir, "report.txt");
      writeFileSync(samplePath, "hello file content", "utf-8");

      const longCaption = `Summary: ${"z".repeat(1200)}`;
      const msg = await client.sendDocument({
        chatId: 42,
        file: { path: samplePath },
        caption: longCaption,
      });

      expect(msg.message_id).toBeGreaterThanOrEqual(100);
      expect(mockServer.calls.some((c) => c.method === "sendDocument")).toBe(
        true
      );
      const followUp = mockServer.calls.find((c) => c.method === "sendMessage");
      expect(followUp).toBeDefined();
      expect(followUp?.body?.reply_to_message_id).toBe(msg.message_id);

      const oversized = new Uint8Array(TELEGRAM_MAX_UPLOAD_BYTES + 1);
      await expect(
        client.sendPhoto({
          chatId: 42,
          file: { buffer: oversized, filename: "huge.png" },
        })
      ).rejects.toBeInstanceOf(PulsegramError);
    } finally {
      ws.cleanup();
    }
  });

  it("downloads files via getFile + file endpoint", async () => {
    const client = createTestClient();
    mockServer.registerFile(
      "file_abc",
      "documents/test.txt",
      "owner attachment"
    );

    const downloaded = await client.downloadFile("file_abc");
    expect(downloaded.filePath).toBe("documents/test.txt");
    expect(downloaded.data.toString("utf-8")).toBe("owner attachment");
  });

  it("redacts the bot token if a network error includes the request URL", async () => {
    const badClient = new TelegramClient({
      botToken: mockServer.botToken,
      apiBaseUrl: "http://127.0.0.1:1",
      maxRetries: 0,
      requestTimeoutMs: 1000,
    });

    await expect(badClient.getMe()).rejects.toSatisfy((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      return !msg.includes(mockServer.botToken);
    });
  });

  it("escapes HTML in editMessageText and preserves full plain text on 400 parse fallback", async () => {
    const client = createTestClient();
    const raw = "Price < 100 and count > 5 & status = ok";

    await client.editMessageText({
      chatId: 42,
      messageId: 10,
      text: raw,
    });

    const editCall = mockServer.calls.find(
      (c) => c.method === "editMessageText"
    );
    expect(editCall?.body?.parse_mode).toBe("HTML");
    expect(editCall?.body?.text).toBe(
      "Price &lt; 100 and count &gt; 5 &amp; status = ok"
    );

    mockServer.reset();
    mockServer.queueError("editMessageText", {
      statusCode: 400,
      errorCode: 400,
      description: "Bad Request: can't parse entities: Unsupported start tag",
    });

    await client.editMessageText({
      chatId: 42,
      messageId: 10,
      text: raw,
    });

    const fallbackCalls = mockServer.calls.filter(
      (c) => c.method === "editMessageText"
    );
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[1]?.body?.parse_mode).toBeUndefined();
    expect(fallbackCalls[1]?.body?.text).toBe(raw);
  });
});
