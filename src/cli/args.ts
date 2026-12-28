import { parseDuration } from "../core/duration.js";
import { createValidationError } from "../core/errors.js";
import type {
  AlertLevel,
  OnMismatchMode,
  OversizeMode,
  PromptButton,
  ReceiverTarget,
} from "../core/types.js";
import { PULSEGRAM_VERSION } from "../hub/server.js";
import type { PulsegramClientConfig, PulsegramMode } from "../sdk/types.js";

const POSITIVE_INT_REGEX = /^\d+$/u;

export interface GlobalCliFlags {
  readonly json: boolean;
  readonly help: boolean;
  readonly version: boolean;
  readonly dataDir?: string | undefined;
  readonly hubUrl?: string | undefined;
  readonly hubPort?: number | undefined;
  readonly mode?: PulsegramMode | undefined;
  readonly noSpawn: boolean;
  readonly noFallback: boolean;
}

export const GLOBAL_OPTIONS_SPEC = {
  json: { type: "boolean" as const, default: false },
  help: { type: "boolean" as const, short: "h", default: false },
  version: { type: "boolean" as const, short: "v", default: false },
  "data-dir": { type: "string" as const },
  "hub-url": { type: "string" as const },
  "hub-port": { type: "string" as const },
  mode: { type: "string" as const },
  "no-spawn": { type: "boolean" as const, default: false },
  "no-fallback": { type: "boolean" as const, default: false },
};

export const parsePositiveIntFlag = (
  raw: string | undefined,
  flagName: string
): number | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_REGEX.test(trimmed)) {
    throw createValidationError(
      `Invalid value for ${flagName}: "${raw}" (expected positive integer)`
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw createValidationError(
      `Invalid value for ${flagName}: "${raw}" (expected positive integer)`
    );
  }
  return num;
};

export const parseReceiverTarget = (
  raw: string,
  flagName = "--to"
): ReceiverTarget => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw createValidationError(
      `Invalid value for ${flagName}: expected a Telegram user ID or @username`
    );
  }
  if (POSITIVE_INT_REGEX.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw createValidationError(`Invalid user ID for ${flagName}: "${raw}"`);
    }
    return num;
  }
  return trimmed;
};

export const parseOptionalDurationMs = (
  raw: string | undefined,
  flagName: string
): number | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  try {
    return parseDuration(raw);
  } catch (error) {
    throw createValidationError(
      `Invalid duration for ${flagName}: "${raw}" (${error instanceof Error ? error.message : String(error)})`,
      { cause: error }
    );
  }
};

export const parseAlertLevel = (
  raw: string | undefined
): AlertLevel | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (
    raw === "info" ||
    raw === "success" ||
    raw === "warn" ||
    raw === "error" ||
    raw === "critical"
  ) {
    return raw;
  }
  throw createValidationError(
    `Invalid --level "${raw}" (expected info, success, warn, error, or critical)`
  );
};

export const parseOversizeMode = (
  raw: string | undefined
): OversizeMode | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "chunk" || raw === "document") {
    return raw;
  }
  throw createValidationError(
    `Invalid --oversize "${raw}" (expected chunk or document)`
  );
};

export const parseOnMismatch = (
  raw: string | undefined
): OnMismatchMode | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "resolve" || raw === "reprompt") {
    return raw;
  }
  throw createValidationError(
    `Invalid --on-mismatch "${raw}" (expected resolve or reprompt)`
  );
};

export const parseMode = (
  raw: string | undefined
): PulsegramMode | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "auto" || raw === "hub" || raw === "direct") {
    return raw;
  }
  throw createValidationError(
    `Invalid --mode "${raw}" (expected auto, hub, or direct)`
  );
};

export const parseButtonSpecs = (
  raw: string | undefined
): PromptButton[] | undefined => {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const items = raw
    .split("|")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (items.length === 0) {
    return undefined;
  }
  return items.map((item) => {
    const eqIdx = item.indexOf("=");
    if (eqIdx > 0 && eqIdx < item.length - 1) {
      return {
        label: item.slice(0, eqIdx).trim(),
        value: item.slice(eqIdx + 1).trim(),
      };
    }
    return { label: item, value: item };
  });
};

export const parseKeyValueFields = (
  entries: readonly string[] | undefined
): Record<string, string> | undefined => {
  if (entries === undefined || entries.length === 0) {
    return undefined;
  }
  const fields: Record<string, string> = {};
  for (const entry of entries) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) {
      throw createValidationError(
        `Invalid --field "${entry}" (expected key=value)`
      );
    }
    const key = entry.slice(0, eqIdx).trim();
    const val = entry.slice(eqIdx + 1).trim();
    if (key.length === 0) {
      throw createValidationError(
        `Invalid --field "${entry}" (key cannot be empty)`
      );
    }
    fields[key] = val;
  }
  return fields;
};

export const buildClientConfigFromGlobals = (
  globals: GlobalCliFlags
): PulsegramClientConfig => ({
  dataDir: globals.dataDir,
  hubUrl: globals.hubUrl,
  hubPort: globals.hubPort,
  mode: globals.mode,
  autoSpawnDaemon: globals.noSpawn ? false : undefined,
  fallbackToDirect: globals.noFallback ? false : undefined,
});

export const ROOT_HELP_TEXT = `pulsegram v${PULSEGRAM_VERSION} — Multi-receiver Telegram notification, prompt, and relay toolkit

Usage:
  pulsegram <command> [options]

Commands:
  init        Configure bot token and self-registration password
  send        Send a notification, alert, file, photo, or buttons to receiver(s)
  ask         Ask a registered receiver a question and wait for a reply
  wait        Wait for a reply to an existing prompt ID or Telegram message ID
  messages    List recent inbound/outbound Telegram messages
  edit        Edit a previously sent Telegram message
  delete      Delete a previously sent Telegram message
  cancel      Cancel a pending prompt (or "all")
  receivers   Manage registered receivers (list, remove)
  admin       Configure the bot admin user ID (show, set, clear)
  daemon      Manage the local hub daemon (start, stop, status, restart)
  mcp         Start the stdio MCP server for AI assistants
  doctor      Run environment, config, Telegram API, receivers, and hub checks

Global Options:
  --json                 Output structured JSON
  --data-dir <path>      Override pulsegram data directory
  --hub-url <url>        Override hub URL (default http://127.0.0.1:47821)
  --hub-port <port>      Override local hub port
  --mode <mode>          Delivery mode: auto | hub | direct
  --no-spawn             Do not auto-spawn the local hub daemon
  --no-fallback          Do not fall back to direct Telegram delivery
  -h, --help             Show help for a command
  -v, --version          Show version

Exit Codes:
  0  Success / matched reply
  1  Error
  2  Timeout waiting for reply
  3  Reply received but did not match expected matcher
  4  Prompt cancelled`;

const COMMAND_HELP: Readonly<Record<string, string>> = {
  init: `Usage: pulsegram init [options]

Options:
  --token <botToken>     Telegram Bot API token from @BotFather
  --password <password>  Password users enter on /start to register (prompted if omitted)
  --admin <userId>       Optional Telegram user ID of the bot admin
  --port <port>          Local hub daemon port (default 47821)
  --force                Overwrite existing config.json without prompting`,

  send: `Usage: pulsegram send [text...] (--to <id|@username> | --all) [options]

Options:
  --to <id|@username>    Target registered receiver (repeatable)
  --all                  Broadcast to all registered receivers
  --stdin                Read message text from stdin
  --title <title>        Bold header title
  --source <name>        Source label
  --level <level>        info | success | warn | error | critical
  --field <key=value>    Structured metadata field (repeatable)
  --silent               Send without notification sound
  --force                Deliver even if receiver muted alerts
  --file <path>          Send a local file as a document
  --photo <path>         Send a local image as a photo
  --caption <text>       Caption for --file or --photo
  --buttons <spec>       Inline buttons: "Yes|No" or "Approve=approve|Skip=skip"
  --ttl <duration>       Button prompt lifetime (default 15m)
  --no-unreplied         Require button tap or explicit quote-reply
  --dedupe-key <key>     Deduplication key (per receiver)
  --cooldown <duration>  Deduplication cooldown window
  --oversize <mode>      chunk | document
  --reply-to <msgId>     Reply to a specific Telegram message ID`,

  ask: `Usage: pulsegram ask <question...> --to <id|@username> [options]

Options:
  --to <id|@username>       Target registered receiver (required)
  --buttons <spec>          Inline buttons: "Yes|No" or "Approve=approve|Skip=skip"
  --match <text>            Expected reply text (repeatable)
  --regex <pattern>         Expected reply regex pattern
  --case-sensitive          Case-sensitive matcher evaluation
  --on-mismatch <mode>      resolve | reprompt (default resolve)
  --max-reprompts <n>       Maximum reprompt attempts (default 2)
  --timeout <duration>      Wait timeout (default 60s)
  --ttl <duration>          Prompt lifetime on Telegram (defaults to --timeout)
  --no-unreplied            Require button tap or explicit quote-reply
  --source <name>           Source label
  --silent                  Send without notification sound`,

  wait: `Usage: pulsegram wait <promptIdOrMessageId> [options]

Options:
  --to <id|@username>       Receiver scope (recommended for numeric message IDs)
  --timeout <duration>      Wait timeout (default 30s)
  --match <text>            Expected reply text (repeatable)
  --regex <pattern>         Expected reply regex pattern
  --case-sensitive          Case-sensitive matcher evaluation
  --no-unreplied            Require explicit quote-reply when waiting on message ID`,

  messages: `Usage: pulsegram messages [options]

Options:
  --to <id|@username>       Filter to a specific registered receiver
  --direction <dir>         inbound | outbound | all (default all)
  --limit <n>               Maximum messages to show (default 20)
  --since <duration>        Only include messages from the last duration (e.g. 1h, 30m)`,

  edit: `Usage: pulsegram edit <telegramMessageId> <text...> --to <id|@username> [options]

Options:
  --to <id|@username>       Receiver whose message should be edited (required)
  --plain                   Send edit without HTML parse mode`,

  delete: `Usage: pulsegram delete <telegramMessageId> --to <id|@username>

Options:
  --to <id|@username>       Receiver whose message should be deleted (required)`,

  cancel: `Usage: pulsegram cancel <promptId|shortId|all> [options]

Options:
  --to <id|@username>       Scope "all" cancellation to one receiver`,

  receivers: `Usage: pulsegram receivers <list|remove <id|@username>>

Subcommands:
  list                      List all registered receivers
  remove <id|@username>     Unregister a receiver and cancel their pending prompts`,

  admin: `Usage: pulsegram admin <show|set <userId>|clear>

Subcommands:
  show                      Show the currently configured bot admin user ID
  set <userId>              Set the Telegram user ID of the bot admin in config.json
  clear                     Remove the configured bot admin from config.json`,

  daemon: `Usage: pulsegram daemon <start|stop|status|restart> [options]

Options:
  --foreground              Run the hub daemon in the foreground (with "start" or "restart")
  --extension <path>        Load a custom bot extension module (with "start" or "restart")`,

  mcp: `Usage: pulsegram mcp [options]

Starts the stdio Model Context Protocol (MCP) server for AI assistants.`,

  doctor: `Usage: pulsegram doctor [options]

Checks Node.js version, node:sqlite, data directory, bot token, registration password, receivers, and hub daemon.`,
};

export const getCommandHelpText = (command: string): string =>
  COMMAND_HELP[command] ?? ROOT_HELP_TEXT;
