import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  loadConfigFile,
  readHubSecretIfExists,
  resolveDefaultDataDir,
} from "../core/config.js";
import { PulsegramError } from "../core/errors.js";
import { createLogger, redactSecrets } from "../core/logger.js";
import type { MessageRecord } from "../core/types.js";
import { PULSEGRAM_VERSION } from "../hub/server.js";
import { createClient } from "../sdk/client.js";
import type { PulsegramClient, PulsegramClientConfig } from "../sdk/types.js";

const MCP_DEFAULT_WAIT_SECONDS = 30;
const MCP_MAX_WAIT_SECONDS = 50;
const MCP_DEFAULT_PROMPT_TTL_SECONDS = 900;
const MCP_DEFAULT_LIST_LIMIT = 20;
const MCP_MAX_LIST_LIMIT = 50;
const MCP_MAX_MESSAGE_BODY_CHARS = 4000;

export interface PulsegramMcpOptions {
  readonly client?: PulsegramClient | undefined;
  readonly clientConfig?: PulsegramClientConfig | undefined;
}

interface ToolTextResult {
  readonly [key: string]: unknown;
  readonly content: { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
}

const okJson = (payload: unknown): ToolTextResult => ({
  content: [{ type: "text", text: JSON.stringify(payload) }],
});

const errorJson = (
  error: unknown,
  secrets: readonly string[]
): ToolTextResult => {
  const code = error instanceof PulsegramError ? error.code : "INTERNAL_ERROR";
  const rawMessage = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code,
            message: redactSecrets(rawMessage, secrets),
          },
        }),
      },
    ],
  };
};

const truncateMessageBody = (msg: MessageRecord): MessageRecord => {
  if (msg.text === null || msg.text.length <= MCP_MAX_MESSAGE_BODY_CHARS) {
    return msg;
  }
  return {
    ...msg,
    text: `${msg.text.slice(0, MCP_MAX_MESSAGE_BODY_CHARS)}... [truncated]`,
  };
};

const clampSeconds = (
  value: number | undefined,
  fallback: number,
  max: number
): number => {
  const raw = value ?? fallback;
  return Math.max(1, Math.min(max, Math.floor(raw)));
};

const clampLimit = (value: number | undefined): number =>
  Math.max(
    1,
    Math.min(MCP_MAX_LIST_LIMIT, Math.floor(value ?? MCP_DEFAULT_LIST_LIMIT))
  );

const collectSecrets = (
  clientConfig: PulsegramClientConfig | undefined
): string[] => {
  const candidates: (string | undefined)[] = [
    clientConfig?.botToken,
    clientConfig?.hubSecret,
    clientConfig?.registrationPassword,
    process.env.PULSEGRAM_BOT_TOKEN,
    process.env.PULSEGRAM_HUB_SECRET,
    process.env.PULSEGRAM_REGISTER_PASSWORD,
  ];
  const dataDir =
    clientConfig?.dataDir ??
    resolveDefaultDataDir(clientConfig?.env ?? process.env);
  try {
    const fileCfg = loadConfigFile(dataDir);
    candidates.push(fileCfg.botToken, fileCfg.hubSecret);
  } catch {
    // Ignore missing/unreadable config while collecting redaction secrets
  }
  try {
    candidates.push(readHubSecretIfExists(dataDir));
  } catch {
    // Ignore unreadable secret file
  }
  return candidates.filter((v): v is string => v !== undefined && v.length > 0);
};

const ReceiverTargetInputSchema = z.union([
  z.number().int().positive(),
  z.string().min(1).max(64),
]);

export const createPulsegramMcpServer = (
  options: PulsegramMcpOptions = {}
): McpServer => {
  const server = new McpServer({
    name: "pulsegram",
    version: PULSEGRAM_VERSION,
  });

  const secrets = collectSecrets(options.clientConfig);
  let cachedClient: PulsegramClient | null = options.client ?? null;

  const getClient = (): PulsegramClient => {
    cachedClient ??= createClient({
      ...options.clientConfig,
      logger:
        options.clientConfig?.logger ??
        createLogger({ scope: "pulsegram-mcp", level: "warn", secrets }),
    });
    return cachedClient;
  };

  const runTool = async (
    handler: (client: PulsegramClient) => Promise<unknown>
  ): Promise<ToolTextResult> => {
    try {
      const result = await handler(getClient());
      return okJson(result);
    } catch (error) {
      return errorJson(error, secrets);
    }
  };

  server.registerTool(
    "list_receivers",
    {
      description:
        "List registered Telegram receivers (user IDs, usernames, names, and mute status).",
      inputSchema: {},
    },
    async () =>
      await runTool(async (client) => {
        const receivers = await client.listReceivers();
        return { count: receivers.length, receivers };
      })
  );

  server.registerTool(
    "send_message",
    {
      description:
        "Send a notification or alert message to a registered receiver on Telegram (or broadcast to all with all=true). Optionally attach inline buttons to create a trackable prompt.",
      inputSchema: {
        to: ReceiverTargetInputSchema.optional().describe(
          "Registered Telegram user ID or @username. Required unless all=true."
        ),
        all: z
          .boolean()
          .optional()
          .describe("Broadcast to all registered receivers."),
        text: z.string().min(1).describe("Message body to send on Telegram."),
        title: z.string().optional().describe("Optional bold header title."),
        level: z
          .enum(["info", "success", "warn", "error", "critical"])
          .optional()
          .describe("Optional alert severity level."),
        source: z
          .string()
          .optional()
          .describe("Optional source tag identifying the sender or task."),
        silent: z
          .boolean()
          .optional()
          .describe("Send silently without notification sound."),
        force: z
          .boolean()
          .optional()
          .describe("Deliver even if the receiver has muted alerts."),
        buttons: z
          .array(z.string().min(1))
          .max(16)
          .optional()
          .describe(
            "Optional inline keyboard button labels. Creates a prompt and returns promptId and shortId."
          ),
        ttlSeconds: z
          .number()
          .int()
          .min(10)
          .max(86_400)
          .optional()
          .describe(
            "Optional button prompt lifetime in seconds (default 900s)."
          ),
      },
    },
    async (args) => {
      const hasTo = args.to !== undefined;
      const hasAll = args.all === true;
      if (!hasTo && !hasAll) {
        return errorJson(
          new PulsegramError(
            "VALIDATION_ERROR",
            'Specify either "to" (user ID / @username) or "all: true".'
          ),
          secrets
        );
      }
      if (hasTo && hasAll) {
        return errorJson(
          new PulsegramError(
            "VALIDATION_ERROR",
            'Cannot specify both "to" and "all: true".'
          ),
          secrets
        );
      }

      return await runTool(async (client) => {
        const ttlMs =
          args.ttlSeconds === undefined ? undefined : args.ttlSeconds * 1000;
        if (hasAll || args.to === undefined) {
          return await client.broadcast(args.text, {
            all: true,
            title: args.title,
            level: args.level,
            source: args.source,
            silent: args.silent,
            force: args.force,
            buttons: args.buttons,
            ttlMs,
          });
        }
        const handle = await client.send(args.text, {
          to: args.to,
          title: args.title,
          level: args.level,
          source: args.source,
          silent: args.silent,
          force: args.force,
          buttons: args.buttons,
          ttlMs,
        });
        return {
          chatId: handle.chatId,
          messageId: handle.id,
          telegramMessageId: handle.telegramMessageId,
          promptId: handle.promptId,
          shortId: handle.shortId,
          suppressed: handle.suppressed,
          suppressedCount: handle.suppressedCount,
          muted: handle.muted,
          deliveredVia: handle.deliveredVia,
        };
      });
    }
  );

  server.registerTool(
    "ask_user",
    {
      description:
        "Ask a registered receiver a question on Telegram (optionally with quick-reply buttons) and wait briefly for a reply. If no reply arrives within timeoutSeconds (max 50s), the prompt stays open on Telegram until promptTtlSeconds expires so you can call wait_for_reply later.",
      inputSchema: {
        to: ReceiverTargetInputSchema.describe(
          "Registered Telegram user ID or @username."
        ),
        question: z
          .string()
          .min(1)
          .describe("Question text to send to the receiver."),
        options: z
          .array(z.string().min(1))
          .max(16)
          .optional()
          .describe("Optional inline keyboard quick-reply button labels."),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(MCP_MAX_WAIT_SECONDS)
          .optional()
          .describe("Seconds to wait in this call (default 30, max 50)."),
        promptTtlSeconds: z
          .number()
          .int()
          .min(10)
          .max(86_400)
          .optional()
          .describe(
            "How long the prompt stays open on Telegram in seconds (default 900)."
          ),
        allowUnreplied: z
          .boolean()
          .optional()
          .describe(
            "Allow a plain reply without Telegram quote-reply when unambiguous (default true)."
          ),
        source: z.string().optional().describe("Optional source tag."),
      },
    },
    async (args) =>
      await runTool(async (client) => {
        const waitSec = clampSeconds(
          args.timeoutSeconds,
          MCP_DEFAULT_WAIT_SECONDS,
          MCP_MAX_WAIT_SECONDS
        );
        const ttlSec = Math.max(
          waitSec,
          args.promptTtlSeconds ?? MCP_DEFAULT_PROMPT_TTL_SECONDS
        );
        const result = await client.ask(args.question, {
          to: args.to,
          buttons: args.options,
          timeoutMs: waitSec * 1000,
          ttlMs: ttlSec * 1000,
          allowUnreplied: args.allowUnreplied,
          source: args.source,
        });
        if (result.status === "timed_out") {
          return {
            ...result,
            hint: "No reply arrived before the wait window elapsed. The prompt remains open on Telegram; call wait_for_reply with this promptId to continue waiting.",
          };
        }
        return result;
      })
  );

  server.registerTool(
    "wait_for_reply",
    {
      description:
        "Wait for a reply to an existing prompt (by promptId/shortId) or a previously sent message (by telegramMessageId).",
      inputSchema: {
        promptId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Prompt ID or shortId returned by ask_user or send_message."
          ),
        telegramMessageId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Telegram message ID returned by send_message."),
        to: ReceiverTargetInputSchema.optional().describe(
          "Receiver user ID or @username (recommended when using telegramMessageId)."
        ),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(MCP_MAX_WAIT_SECONDS)
          .optional()
          .describe("Seconds to wait for a reply (default 30, max 50)."),
        allowUnreplied: z
          .boolean()
          .optional()
          .describe(
            "Allow an unambiguous un-replied message when waiting on telegramMessageId (default true)."
          ),
      },
    },
    async (args) => {
      const target = args.promptId ?? args.telegramMessageId;
      if (target === undefined) {
        return errorJson(
          new PulsegramError(
            "VALIDATION_ERROR",
            "Provide either promptId or telegramMessageId."
          ),
          secrets
        );
      }
      const waitSec = clampSeconds(
        args.timeoutSeconds,
        MCP_DEFAULT_WAIT_SECONDS,
        MCP_MAX_WAIT_SECONDS
      );
      return await runTool(
        async (client) =>
          await client.waitForReply(target, {
            to: args.to,
            timeoutMs: waitSec * 1000,
            allowUnreplied: args.allowUnreplied,
          })
      );
    }
  );

  server.registerTool(
    "list_pending_prompts",
    {
      description:
        "List currently open (pending) interactive prompts, optionally filtered by receiver.",
      inputSchema: {
        to: ReceiverTargetInputSchema.optional().describe(
          "Optional receiver user ID or @username filter."
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MCP_MAX_LIST_LIMIT)
          .optional()
          .describe("Maximum pending prompts to return (default 20, max 50)."),
      },
    },
    async (args) =>
      await runTool(async (client) => {
        const prompts = await client.listPrompts({
          to: args.to,
          status: "pending",
          limit: clampLimit(args.limit),
        });
        return { count: prompts.length, prompts };
      })
  );

  server.registerTool(
    "cancel_prompt",
    {
      description:
        'Cancel a pending prompt by promptId or shortId, or pass "all" to cancel every pending prompt (optionally scoped to one receiver via "to").',
      inputSchema: {
        promptId: z
          .string()
          .min(1)
          .describe(
            'Prompt ID, shortId, or "all" to cancel all pending prompts.'
          ),
        to: ReceiverTargetInputSchema.optional().describe(
          'Optional receiver scope when promptId is "all".'
        ),
      },
    },
    async (args) =>
      await runTool(async (client) => {
        if (args.promptId.trim().toLowerCase() === "all") {
          return await client.cancelAllPrompts(
            args.to === undefined ? undefined : { to: args.to }
          );
        }
        const prompt = await client.cancelPrompt(args.promptId);
        return { cancelled: prompt.status === "cancelled", prompt };
      })
  );

  server.registerTool(
    "get_recent_messages",
    {
      description:
        "Retrieve recent Telegram messages exchanged with registered receivers (inbound, outbound, or all).",
      inputSchema: {
        to: ReceiverTargetInputSchema.optional().describe(
          "Optional receiver user ID or @username filter."
        ),
        direction: z
          .enum(["inbound", "outbound", "all"])
          .optional()
          .describe("Filter by direction (default all)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MCP_MAX_LIST_LIMIT)
          .optional()
          .describe("Maximum messages to return (default 20, max 50)."),
        sinceMinutes: z
          .number()
          .int()
          .min(1)
          .max(43_200)
          .optional()
          .describe("Only include messages from the last N minutes."),
      },
    },
    async (args) =>
      await runTool(async (client) => {
        const direction =
          args.direction === "inbound" || args.direction === "outbound"
            ? args.direction
            : undefined;
        const sinceMs =
          args.sinceMinutes === undefined
            ? undefined
            : Date.now() - args.sinceMinutes * 60_000;
        const messages = await client.getMessages({
          to: args.to,
          direction,
          limit: clampLimit(args.limit),
          sinceMs,
        });
        const truncated = messages.map(truncateMessageBody);
        return { count: truncated.length, messages: truncated };
      })
  );

  server.registerTool(
    "get_status",
    {
      description:
        "Check pulsegram hub daemon health, Telegram polling status, registered receiver count, and pending prompt count.",
      inputSchema: {},
    },
    async () => await runTool(async (client) => await client.getStatus())
  );

  return server;
};

export const startMcpStdioServer = async (
  options: PulsegramMcpOptions = {}
): Promise<{
  readonly server: McpServer;
  readonly transport: StdioServerTransport;
  readonly close: () => Promise<void>;
}> => {
  const server = createPulsegramMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return {
    server,
    transport,
    close: async () => {
      await server.close();
    },
  };
};
