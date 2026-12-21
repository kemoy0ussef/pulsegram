import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import type {
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from "../../src/telegram/types.js";

export interface RecordedTelegramCall {
  readonly method: string;
  readonly contentType: string;
  readonly body: Record<string, unknown> | null;
  readonly rawBody: Buffer;
}

export interface QueuedTelegramError {
  readonly statusCode: number;
  readonly errorCode: number;
  readonly description: string;
  readonly retryAfterSeconds?: number | undefined;
}

export interface MockTelegramOptions {
  readonly botToken?: string | undefined;
  readonly mockPollCapMs?: number | undefined;
}

export interface MockTelegramServer {
  readonly baseUrl: string;
  readonly botToken: string;
  readonly calls: RecordedTelegramCall[];
  readonly pushUpdate: (update: TelegramUpdate) => void;
  readonly queueError: (method: string, error: QueuedTelegramError) => void;
  readonly registerFile: (
    fileId: string,
    filePath: string,
    content: Buffer | string
  ) => void;
  readonly reset: () => void;
  readonly close: () => Promise<void>;
}

type MethodHandler = (
  body: Record<string, unknown> | null,
  res: ServerResponse,
  req: IncomingMessage
) => void;

interface PendingPollWaiter {
  readonly offset: number;
  readonly flush: () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const sendJson = (res: ServerResponse, statusCode: number, data: unknown) => {
  if (res.writableEnded) {
    return;
  }
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
};

const sendOk = (res: ServerResponse, result: unknown) => {
  sendJson(res, 200, { ok: true, result });
};

const parseJsonRecord = (
  contentType: string,
  rawBody: Buffer
): Record<string, unknown> | null => {
  if (!contentType.includes("application/json") || rawBody.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf-8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export const createMockTelegramServer = async (
  optionsOrToken: string | MockTelegramOptions = {}
): Promise<MockTelegramServer> => {
  const opts: MockTelegramOptions =
    typeof optionsOrToken === "string"
      ? { botToken: optionsOrToken }
      : optionsOrToken;
  const botToken =
    opts.botToken ?? "123456789:TEST_BOT_TOKEN_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const mockPollCapMs = opts.mockPollCapMs ?? 250;

  const calls: RecordedTelegramCall[] = [];
  const updates: TelegramUpdate[] = [];
  const pollWaiters = new Set<PendingPollWaiter>();
  const errorQueues = new Map<string, QueuedTelegramError[]>();
  const filesById = new Map<
    string,
    { readonly filePath: string; readonly content: Buffer }
  >();
  const filesByPath = new Map<string, Buffer>();
  let nextMessageId = 100;

  const botUser: TelegramUser = {
    id: 999_001,
    is_bot: true,
    first_name: "PulsegramTestBot",
    username: "pulsegram_test_bot",
  };

  const makeMessage = (
    body: Record<string, unknown> | null,
    id: number
  ): TelegramMessage => ({
    message_id: id,
    date: Math.floor(Date.now() / 1000),
    chat: {
      id: typeof body?.chat_id === "number" ? body.chat_id : 0,
      type: "private",
    },
    from: botUser,
    text: typeof body?.text === "string" ? body.text : undefined,
  });

  const consumeMatchingUpdates = (offset: number): TelegramUpdate[] => {
    if (offset > 0) {
      for (let i = updates.length - 1; i >= 0; i -= 1) {
        const item = updates[i];
        if (item !== undefined && item.update_id < offset) {
          updates.splice(i, 1);
        }
      }
    }
    return updates.filter((u) => u.update_id >= offset);
  };

  const flushAllPollWaiters = () => {
    for (const waiter of pollWaiters) {
      waiter.flush();
    }
  };

  const handleGetUpdates: MethodHandler = (body, res) => {
    const offset = typeof body?.offset === "number" ? body.offset : 0;
    const timeoutSec = typeof body?.timeout === "number" ? body.timeout : 0;
    const immediate = consumeMatchingUpdates(offset);

    if (immediate.length > 0 || timeoutSec <= 0) {
      sendOk(res, immediate);
      return;
    }

    const waitMs = Math.min(timeoutSec * 1000, mockPollCapMs);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      pollWaiters.delete(waiter);
      res.off("close", onAbort);
    };

    const flush = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      sendOk(res, consumeMatchingUpdates(offset));
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
    };

    const waiter: PendingPollWaiter = { offset, flush };
    const timer = setTimeout(flush, waitMs);
    pollWaiters.add(waiter);
    res.once("close", onAbort);
  };

  const handleSendLike: MethodHandler = (body, res) => {
    const id = nextMessageId;
    nextMessageId += 1;
    sendOk(res, makeMessage(body, id));
  };

  const handleEditLike: MethodHandler = (body, res) => {
    const id = typeof body?.message_id === "number" ? body.message_id : 0;
    sendOk(res, makeMessage(body, id));
  };

  const handleGetFile: MethodHandler = (body, res) => {
    const fileId = typeof body?.file_id === "string" ? body.file_id : "";
    const entry = filesById.get(fileId);
    if (entry === undefined) {
      sendJson(res, 400, {
        ok: false,
        error_code: 400,
        description: "Bad Request: invalid file_id",
      });
      return;
    }
    sendOk(res, {
      file_id: fileId,
      file_unique_id: `uniq_${fileId}`,
      file_size: entry.content.byteLength,
      file_path: entry.filePath,
    });
  };

  const handlers: Readonly<Record<string, MethodHandler>> = {
    getMe: (_body, res) => {
      sendOk(res, botUser);
    },
    getUpdates: handleGetUpdates,
    sendMessage: handleSendLike,
    sendPhoto: handleSendLike,
    sendDocument: handleSendLike,
    editMessageText: handleEditLike,
    editMessageReplyMarkup: handleEditLike,
    deleteMessage: (_body, res) => {
      sendOk(res, true);
    },
    answerCallbackQuery: (_body, res) => {
      sendOk(res, true);
    },
    setMyCommands: (_body, res) => {
      sendOk(res, true);
    },
    deleteMyCommands: (_body, res) => {
      sendOk(res, true);
    },
    setChatMenuButton: (_body, res) => {
      sendOk(res, true);
    },
    getFile: handleGetFile,
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const [urlPath = "/"] = (req.url ?? "/").split("?");

      const filePrefix = `/file/bot${botToken}/`;
      if (urlPath.startsWith(filePrefix)) {
        const requestedPath = urlPath.slice(filePrefix.length);
        const content = filesByPath.get(requestedPath);
        if (content === undefined) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(content);
        return;
      }

      const apiPrefix = `/bot${botToken}/`;
      if (!urlPath.startsWith(apiPrefix)) {
        sendJson(res, 401, {
          ok: false,
          error_code: 401,
          description: "Unauthorized",
        });
        return;
      }

      const method = urlPath.slice(apiPrefix.length);
      const contentType = req.headers["content-type"] ?? "";
      const body = parseJsonRecord(contentType, rawBody);
      calls.push({ method, contentType, body, rawBody });

      const nextErr = errorQueues.get(method)?.shift();
      if (nextErr !== undefined) {
        sendJson(res, nextErr.statusCode, {
          ok: false,
          error_code: nextErr.errorCode,
          description: nextErr.description,
          ...(nextErr.retryAfterSeconds === undefined
            ? {}
            : { parameters: { retry_after: nextErr.retryAfterSeconds } }),
        });
        return;
      }

      const handler = handlers[method];
      if (handler === undefined) {
        sendJson(res, 404, {
          ok: false,
          error_code: 404,
          description: `Unknown method ${method}`,
        });
        return;
      }

      handler(body, res, req);
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Mock Telegram server failed to bind TCP port");
  }

  const baseUrl = `http://127.0.0.1:${String(address.port)}`;

  return {
    baseUrl,
    botToken,
    calls,
    pushUpdate: (update) => {
      updates.push(update);
      for (const waiter of pollWaiters) {
        if (update.update_id >= waiter.offset) {
          waiter.flush();
        }
      }
    },
    queueError: (method, error) => {
      const list = errorQueues.get(method) ?? [];
      list.push(error);
      errorQueues.set(method, list);
    },
    registerFile: (fileId, filePath, content) => {
      const buf =
        typeof content === "string" ? Buffer.from(content, "utf-8") : content;
      filesById.set(fileId, { filePath, content: buf });
      filesByPath.set(filePath, buf);
    },
    reset: () => {
      calls.length = 0;
      updates.length = 0;
      errorQueues.clear();
      filesById.clear();
      filesByPath.clear();
      nextMessageId = 100;
      flushAllPollWaiters();
    },
    close: async () => {
      flushAllPollWaiters();
      server.close();
      await once(server, "close");
    },
  };
};
