import { PulsegramError } from "../core/errors.js";
import { redactSecrets } from "../core/logger.js";
import type {
  AskResult,
  MessageRecord,
  PromptRecord,
  ReceiverRecord,
} from "../core/types.js";
import type { DaemonStatusInfo } from "../hub/lifecycle.js";
import type {
  BroadcastResult,
  HubStatusResponse,
  MessageHandle,
} from "../sdk/types.js";

export const CLI_EXIT_OK = 0;
export const CLI_EXIT_ERROR = 1;
export const CLI_EXIT_TIMEOUT = 2;
export const CLI_EXIT_UNMATCHED = 3;
export const CLI_EXIT_CANCELLED = 4;

export const writeStdout = (text: string): void => {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
};

export const writeStderr = (text: string): void => {
  process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
};

export const printJson = (value: unknown): void => {
  writeStdout(JSON.stringify(value, null, 2));
};

export const printError = (
  error: unknown,
  json: boolean,
  secrets: readonly string[] = []
): void => {
  const code = error instanceof PulsegramError ? error.code : "ERROR";
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = redactSecrets(rawMessage, secrets);

  if (json) {
    writeStderr(
      JSON.stringify({ error: { code, message: safeMessage } }, null, 2)
    );
    return;
  }
  writeStderr(`Error [${code}]: ${safeMessage}`);
};

export const askResultToExitCode = (result: AskResult): number => {
  switch (result.status) {
    case "answered": {
      return result.matched ? CLI_EXIT_OK : CLI_EXIT_UNMATCHED;
    }
    case "pending":
    case "timed_out": {
      return CLI_EXIT_TIMEOUT;
    }
    case "cancelled": {
      return CLI_EXIT_CANCELLED;
    }
    default: {
      return CLI_EXIT_ERROR;
    }
  }
};

export const serializeMessageHandle = (
  handle: MessageHandle
): Record<string, unknown> => ({
  chatId: handle.chatId,
  id: handle.id,
  telegramMessageId: handle.telegramMessageId,
  promptId: handle.promptId,
  shortId: handle.shortId,
  suppressed: handle.suppressed,
  suppressedCount: handle.suppressedCount,
  muted: handle.muted,
  deliveredVia: handle.deliveredVia,
});

export const formatMessageHandleHuman = (handle: MessageHandle): string => {
  if (handle.muted) {
    return `Suppressed (muted) for chat=${String(handle.chatId)}.`;
  }
  if (handle.suppressed) {
    return `Suppressed by dedupe cooldown for chat=${String(handle.chatId)} (count: ${String(handle.suppressedCount)}).`;
  }
  const parts = [
    `Sent via ${handle.deliveredVia}`,
    `to=${String(handle.chatId)}`,
  ];
  if (handle.telegramMessageId !== null) {
    parts.push(`message_id=${String(handle.telegramMessageId)}`);
  }
  if (handle.promptId !== null) {
    parts.push(`prompt=${handle.shortId ?? handle.promptId}`);
  }
  return parts.join(" | ");
};

export const formatBroadcastResultHuman = (result: BroadcastResult): string => {
  const summary = `Broadcast via ${result.deliveredVia}: ${String(result.deliveredCount)}/${String(result.total)} delivered`;
  const extras: string[] = [];
  if (result.mutedCount > 0) {
    extras.push(`${String(result.mutedCount)} muted`);
  }
  if (result.suppressedCount > 0) {
    extras.push(`${String(result.suppressedCount)} suppressed`);
  }
  if (result.failedCount > 0) {
    extras.push(`${String(result.failedCount)} failed`);
  }
  return extras.length > 0 ? `${summary} (${extras.join(", ")})` : summary;
};

export const formatReceiversHuman = (
  receivers: readonly ReceiverRecord[]
): string => {
  if (receivers.length === 0) {
    return "No registered receivers. Have users send /start and the registration password to your bot.";
  }
  const now = Date.now();
  return receivers
    .map((r) => {
      const cleanUsername =
        r.username === null ? "" : r.username.trim().replace(/^@+/u, "");
      const handle =
        cleanUsername.length > 0 ? `@${cleanUsername}` : "(no @username)";
      const name = [r.firstName, r.lastName].filter(Boolean).join(" ");
      const nameTag = name.length > 0 ? ` (${name})` : "";
      const muteTag =
        r.mutedUntil !== null && r.mutedUntil > now
          ? ` [muted until ${new Date(r.mutedUntil).toISOString()}]`
          : "";
      return `${String(r.userId)} ${handle}${nameTag}${muteTag} — registered ${new Date(r.registeredAt).toISOString()}`;
    })
    .join("\n");
};

export const formatAskResultHuman = (result: AskResult): string => {
  if (result.status === "answered") {
    const val = result.value ?? result.text ?? "";
    const matchTag = result.matched ? "" : " [unmatched]";
    return `${val}${matchTag}`;
  }
  if (result.status === "timed_out") {
    return `Timed out waiting for reply (prompt=${result.promptId || String(result.telegramMessageId ?? "")}).`;
  }
  return `Cancelled (prompt=${result.promptId || String(result.telegramMessageId ?? "")}).`;
};

export const formatMessagesHuman = (
  messages: readonly MessageRecord[]
): string => {
  if (messages.length === 0) {
    return "No messages found.";
  }
  return messages
    .map((m) => {
      const ts = new Date(m.createdAt).toISOString();
      const arrow = m.direction === "inbound" ? "<-" : "->";
      const tgId =
        m.telegramMessageId === null ? "-" : `#${String(m.telegramMessageId)}`;
      const body = (m.text ?? "[media]").replaceAll(/\r?\n/gu, " ");
      return `${ts} [chat=${String(m.chatId)}] ${arrow} ${tgId} ${body}`;
    })
    .join("\n");
};

export const formatPromptHuman = (prompt: PromptRecord): string =>
  `Prompt ${prompt.shortId} (${prompt.id}) [chat=${String(prompt.chatId)}]: status=${prompt.status}`;

export const formatDaemonStatusHuman = (
  status: DaemonStatusInfo,
  hubStatus: HubStatusResponse | null
): string => {
  if (!status.running) {
    return `Hub daemon is stopped (${status.hubUrl}).`;
  }
  const parts = [
    `Hub daemon is running (${status.hubUrl})`,
    status.pid === null ? null : `pid=${String(status.pid)}`,
    hubStatus === null
      ? null
      : `polling=${String(hubStatus.polling)} conflict=${String(hubStatus.conflict)} receivers=${String(hubStatus.receiverCount)} pending=${String(hubStatus.pendingPrompts)}`,
  ].filter((p): p is string => p !== null);
  return parts.join(" | ");
};
