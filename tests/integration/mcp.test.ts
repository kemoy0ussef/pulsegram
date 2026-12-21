import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveConfig } from "../../src/core/config.js";
import { createLogger } from "../../src/core/logger.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { encodeCallbackData } from "../../src/telegram/callback.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../../dist/cli.mjs");
const OWNER_ID = 88_000;
const OTHER_ID = 88_001;

let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const activeClients: Client[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 40_000;

const allocUpdateId = (): number => {
  nextUpdateId += 1;
  return nextUpdateId;
};

const ToolResultContentSchema = z.object({
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
    })
  ),
});

const parseToolJson = <S extends z.ZodType>(
  result: Awaited<ReturnType<Client["callTool"]>>,
  schema: S
): z.infer<S> => {
  const { content } = ToolResultContentSchema.parse(result);
  const text = content.at(0)?.text;
  if (typeof text !== "string") {
    throw new TypeError("Expected text content in MCP tool response");
  }
  return schema.parse(JSON.parse(text));
};

const setupMcpSession = async (): Promise<{
  readonly daemon: HubDaemon;
  readonly client: Client;
}> => {
  const ws = createTempWorkspace("pulsegram-mcp-test-");
  workspaces.push(ws);
  const dataDir = path.join(ws.dir, "data");
  const config = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: "mcp-test-password",
    dataDir,
    apiBaseUrl: mockServer.baseUrl,
    env: {},
  });
  const daemon = await startHubDaemon({
    config,
    listenPort: 0,
    logger: createLogger({ level: "silent" }),
    pollTimeoutSeconds: 1,
    sweeperIntervalMs: 50,
  });
  daemon.repos.upsertReceiver({
    userId: OWNER_ID,
    username: "owner",
    firstName: "Owner",
  });
  daemon.repos.upsertReceiver({
    userId: OTHER_ID,
    username: "teammate",
    firstName: "Teammate",
  });
  activeDaemons.push(daemon);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_ENTRY, "mcp"],
    cwd: tmpdir(),
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      COMSPEC: process.env.COMSPEC ?? "",
      PULSEGRAM_BOT_TOKEN: mockServer.botToken,
      PULSEGRAM_REGISTER_PASSWORD: "mcp-test-password",
      PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
      PULSEGRAM_HUB_URL: daemon.hubUrl,
      PULSEGRAM_DATA_DIR: dataDir,
    },
    stderr: "pipe",
  });

  const client = new Client({
    name: "pulsegram-test-client",
    version: "1.0.0",
  });
  await client.connect(transport);
  activeClients.push(client);
  return { daemon, client };
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer({ mockPollCapMs: 120 });
});

afterEach(async () => {
  mockServer.reset();
  await Promise.all(
    activeClients.splice(0).map(async (c) => {
      await c.close();
    })
  );
  await Promise.all(
    activeDaemons.splice(0).map(async (d) => {
      await d.close();
    })
  );
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

afterAll(async () => {
  await mockServer.close();
});

describe("MCP stdio server integration", () => {
  it("lists all 8 tools with valid standard JSON Schema (Zod v4 compat)", async () => {
    const { client } = await setupMcpSession();
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).toSorted();

    expect(names).toEqual([
      "ask_user",
      "cancel_prompt",
      "get_recent_messages",
      "get_status",
      "list_pending_prompts",
      "list_receivers",
      "send_message",
      "wait_for_reply",
    ]);

    for (const tool of listed.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.description).toBeTruthy();
    }

    const askTool = listed.tools.find((t) => t.name === "ask_user");
    expect(askTool?.inputSchema.properties).toHaveProperty("to");
    expect(askTool?.inputSchema.properties).toHaveProperty("question");
    expect(askTool?.inputSchema.properties).toHaveProperty("timeoutSeconds");
    expect(askTool?.inputSchema.properties).toHaveProperty("promptTtlSeconds");
  });

  it("handles list_receivers, send_message (to/all/buttons), ask_user timeout + wait_for_reply, list/cancel, truncation, and auth errors", async () => {
    const { daemon, client } = await setupMcpSession();

    // 0. list_receivers returns registered receivers
    const receiversRes = await client.callTool({
      name: "list_receivers",
      arguments: {},
    });
    const receivers = parseToolJson(
      receiversRes,
      z.object({
        count: z.number(),
        receivers: z.array(z.object({ userId: z.number() })),
      })
    );
    expect(receivers.count).toBe(2);

    // Unregistered recipient is rejected
    const unregRes = await client.callTool({
      name: "send_message",
      arguments: { to: 999_999, text: "nope" },
    });
    expect(unregRes.isError).toBe(true);

    // Missing to/all is rejected
    const missingTargetRes = await client.callTool({
      name: "send_message",
      arguments: { text: "missing target" },
    });
    expect(missingTargetRes.isError).toBe(true);

    // Broadcast with all: true delivers to both receivers
    const broadcastRes = await client.callTool({
      name: "send_message",
      arguments: { all: true, text: "Hello everyone" },
    });
    const broadcast = parseToolJson(
      broadcastRes,
      z.object({ total: z.number(), deliveredCount: z.number() })
    );
    expect(broadcast.total).toBe(2);
    expect(broadcast.deliveredCount).toBe(2);

    // 1. send_message with buttons creates a trackable prompt
    const sendRes = await client.callTool({
      name: "send_message",
      arguments: {
        to: "@owner",
        text: "Build finished. Deploy?",
        title: "CI",
        level: "info",
        buttons: ["Deploy", "Hold"],
      },
    });
    const sent = parseToolJson(
      sendRes,
      z.object({
        chatId: z.number(),
        telegramMessageId: z.number(),
        promptId: z.string(),
        shortId: z.string(),
      })
    );
    expect(sent.chatId).toBe(OWNER_ID);
    expect(sent.promptId.length).toBeGreaterThan(0);

    // Cancel that first prompt
    const cancelOne = await client.callTool({
      name: "cancel_prompt",
      arguments: { promptId: sent.shortId },
    });
    const cancelParsed = parseToolJson(
      cancelOne,
      z.object({ cancelled: z.boolean() })
    );
    expect(cancelParsed.cancelled).toBe(true);

    // 2. ask_user times out after 1s while prompt stays open (promptTtlSeconds = 60)
    const askTimeoutRes = await client.callTool({
      name: "ask_user",
      arguments: {
        to: OWNER_ID,
        question: "Proceed with migration?",
        options: ["Yes", "No"],
        timeoutSeconds: 1,
        promptTtlSeconds: 60,
      },
    });
    const timedOut = parseToolJson(
      askTimeoutRes,
      z.object({
        status: z.string(),
        promptId: z.string(),
        hint: z.string(),
      })
    );
    expect(timedOut.status).toBe("timed_out");
    expect(timedOut.hint).toContain("wait_for_reply");

    // 3. Prompt is still pending in list_pending_prompts
    const pendingRes = await client.callTool({
      name: "list_pending_prompts",
      arguments: { to: OWNER_ID, limit: 10 },
    });
    const pending = parseToolJson(
      pendingRes,
      z.object({
        count: z.number(),
        prompts: z.array(z.object({ id: z.string(), shortId: z.string() })),
      })
    );
    expect(pending.count).toBe(1);
    const [openPrompt] = pending.prompts;
    if (openPrompt === undefined) {
      throw new Error("Expected open prompt");
    }

    // 4. wait_for_reply picks up button tap on that still-open prompt
    const waitPromise = client.callTool({
      name: "wait_for_reply",
      arguments: { promptId: openPrompt.id, timeoutSeconds: 5 },
    });
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      callback_query: {
        id: "cb-mcp-1",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: encodeCallbackData(openPrompt.shortId, 0),
        message: {
          message_id: 201,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
          text: "Proceed with migration?",
        },
      },
    });
    const waitRes = await waitPromise;
    const answered = parseToolJson(
      waitRes,
      z.object({
        status: z.string(),
        value: z.string(),
        source: z.string(),
      })
    );
    expect(answered.status).toBe("answered");
    expect(answered.value).toBe("Yes");
    expect(answered.source).toBe("button");

    // 5. get_recent_messages truncates huge message bodies (> 4000 chars)
    const hugeBody = "A".repeat(4500);
    daemon.repos.insertMessage({
      direction: "inbound",
      telegramMessageId: 777,
      chatId: OWNER_ID,
      text: hugeBody,
    });
    const recentRes = await client.callTool({
      name: "get_recent_messages",
      arguments: { to: OWNER_ID, direction: "inbound", limit: 5 },
    });
    const recent = parseToolJson(
      recentRes,
      z.object({
        count: z.number(),
        messages: z.array(z.object({ text: z.string().nullable() })),
      })
    );
    const hugeStored = recent.messages.find(
      (m) => m.text !== null && m.text.startsWith("AAAA")
    );
    expect(hugeStored?.text?.endsWith("... [truncated]")).toBe(true);
    expect((hugeStored?.text?.length ?? 0) <= 4020).toBe(true);

    // 6. get_status returns clean status without leaking secrets
    const statusRes = await client.callTool({
      name: "get_status",
      arguments: {},
    });
    const statusRaw = JSON.stringify(statusRes);
    expect(statusRaw).not.toContain(mockServer.botToken);
    expect(statusRaw).not.toContain("mcp-test-password");
    const status = parseToolJson(
      statusRes,
      z.object({
        ok: z.boolean(),
        pendingPrompts: z.number(),
        receiverCount: z.number(),
      })
    );
    expect(status.ok).toBe(true);
    expect(status.pendingPrompts).toBe(0);
    expect(status.receiverCount).toBe(2);

    // 7. Validation error on wait_for_reply with no target returns isError: true
    const badWait = await client.callTool({
      name: "wait_for_reply",
      arguments: {},
    });
    expect(badWait.isError).toBe(true);
  });
});
