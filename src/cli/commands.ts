import { once } from "node:events";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { loadBotExtensionFromFile } from "../bot/loader.js";
import type { BotExtension } from "../bot/types.js";
import {
  getConfigFilePath,
  loadConfigFile,
  readHubSecretIfExists,
  resolveConfig,
  saveConfigFile,
} from "../core/config.js";
import { createConfigError, createValidationError } from "../core/errors.js";
import { createLogger } from "../core/logger.js";
import {
  ensureDaemonRunning,
  getDaemonStatus,
  stopDaemon,
} from "../hub/lifecycle.js";
import { startHubDaemon } from "../hub/server.js";
import { createClient } from "../sdk/client.js";
import { createHubHttpClient } from "../sdk/hub-client.js";
import type { HubStatusResponse, WaitOptions } from "../sdk/types.js";
import {
  parseAlertLevel,
  parseButtonSpecs,
  parseKeyValueFields,
  parseOnMismatch,
  parseOptionalDurationMs,
  parseOversizeMode,
  parsePositiveIntFlag,
  parseReceiverTarget,
  buildClientConfigFromGlobals,
  GLOBAL_OPTIONS_SPEC,
} from "./args.js";
import type { GlobalCliFlags } from "./args.js";
import {
  askResultToExitCode,
  CLI_EXIT_OK,
  formatAskResultHuman,
  formatBroadcastResultHuman,
  formatDaemonStatusHuman,
  formatMessageHandleHuman,
  formatMessagesHuman,
  formatPromptHuman,
  formatReceiversHuman,
  printJson,
  serializeMessageHandle,
  writeStderr,
  writeStdout,
} from "./output.js";

const NUMERIC_ID_REGEX = /^\d+$/u;
const NPX_CACHE_REGEX = /[/\\]_npx[/\\]/u;

const resolveCurrentCliEntry = (): string => {
  const argvEntry = process.argv.at(1);
  if (argvEntry !== undefined && existsSync(argvEntry)) {
    return path.resolve(argvEntry);
  }
  return path.resolve(import.meta.dirname, "cli.mjs");
};

const readStdinText = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf-8")
    );
  }
  return Buffer.concat(chunks).toString("utf-8").trim();
};

const buildMatchSpec = (
  matches: readonly string[] | undefined,
  regexPattern: string | undefined,
  caseSensitive: boolean
): WaitOptions["match"] => {
  const hasMatches = matches !== undefined && matches.length > 0;
  if (hasMatches && regexPattern !== undefined) {
    throw createValidationError(
      "Cannot specify both --match and --regex at the same time."
    );
  }
  if (regexPattern !== undefined) {
    try {
      return new RegExp(regexPattern, caseSensitive ? "u" : "iu");
    } catch (error) {
      throw createValidationError(
        `Invalid --regex pattern "${regexPattern}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }
  if (!hasMatches) {
    return undefined;
  }
  return matches.length === 1 ? matches.at(0) : matches;
};

const waitForAbortSignal = async (signal: AbortSignal): Promise<void> => {
  await once(signal, "abort");
};

const waitForDaemonExit = async (
  closedPromise: Promise<void>
): Promise<void> => {
  const ac = new AbortController();
  const onSignal = () => {
    ac.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await Promise.race([waitForAbortSignal(ac.signal), closedPromise]);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    ac.abort();
  }
};

const withSignalAbort = async <T>(
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const ac = new AbortController();
  const onSignal = () => {
    ac.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await fn(ac.signal);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
};

const waitForMcpShutdown = async (): Promise<void> => {
  const ac = new AbortController();
  const done = () => {
    process.off("SIGINT", done);
    process.off("SIGTERM", done);
    process.stdin.off("end", done);
    process.stdin.off("close", done);
    ac.abort();
  };
  process.once("SIGINT", done);
  process.once("SIGTERM", done);
  process.stdin.once("end", done);
  process.stdin.once("close", done);
  await once(ac.signal, "abort");
};

const resolveSendTargets = (
  rawTo: readonly string[] | undefined,
  all: boolean
): {
  readonly targets: readonly ReturnType<typeof parseReceiverTarget>[];
  readonly isBroadcast: boolean;
} => {
  const list = rawTo ?? [];
  const hasTo = list.length > 0;
  if (!hasTo && !all) {
    throw createValidationError(
      "Missing target receiver. Pass --to <id|@username> or --all."
    );
  }
  if (hasTo && all) {
    throw createValidationError("Cannot specify both --to and --all.");
  }
  const targets = list.map((entry) => parseReceiverTarget(entry, "--to"));
  return { targets, isBroadcast: all || targets.length > 1 };
};

const emitSendOutput = (
  handle: Parameters<typeof serializeMessageHandle>[0],
  json: boolean
): void => {
  if (json) {
    printJson(serializeMessageHandle(handle));
  } else {
    writeStdout(formatMessageHandleHuman(handle));
  }
};

const emitBroadcastOutput = (
  result: Parameters<typeof formatBroadcastResultHuman>[0],
  json: boolean
): void => {
  if (json) {
    printJson(result);
  } else {
    writeStdout(formatBroadcastResultHuman(result));
  }
};

const requireSingleTarget = (
  targets: readonly ReturnType<typeof parseReceiverTarget>[]
): ReturnType<typeof parseReceiverTarget> => {
  const [single] = targets;
  if (single === undefined) {
    throw createValidationError("Missing target receiver.");
  }
  return single;
};

const readSendTextOrThrow = async (
  positionals: readonly string[],
  useStdin: boolean
): Promise<string> => {
  let text = positionals.join(" ").trim();
  if (useStdin || (text.length === 0 && !process.stdin.isTTY)) {
    text = await readStdinText();
  }
  if (text.length === 0) {
    throw createValidationError(
      "Message text is required (pass text arguments, --stdin, or --file/--photo)."
    );
  }
  return text;
};

const handleSendFileBranch = async (params: {
  readonly client: ReturnType<typeof createClient>;
  readonly filePath: string;
  readonly isPhoto: boolean;
  readonly captionFlag: string | undefined;
  readonly positionals: readonly string[];
  readonly sharedOpts: Record<string, unknown>;
  readonly targets: readonly ReturnType<typeof parseReceiverTarget>[];
  readonly isBroadcast: boolean;
  readonly all: boolean;
  readonly json: boolean;
}): Promise<number> => {
  const kind: "document" | "photo" = params.isPhoto ? "photo" : "document";
  const positionalCaption = params.positionals.join(" ").trim();
  const caption =
    params.captionFlag ??
    (positionalCaption.length > 0 ? positionalCaption : undefined);
  const fileOpts = { ...params.sharedOpts, kind, caption };
  if (params.isBroadcast) {
    const result = await params.client.broadcastFile(params.filePath, {
      ...fileOpts,
      to: params.all ? undefined : params.targets,
      all: params.all || undefined,
    });
    emitBroadcastOutput(result, params.json);
    return CLI_EXIT_OK;
  }
  const handle = await params.client.sendFile(params.filePath, {
    ...fileOpts,
    to: requireSingleTarget(params.targets),
  });
  emitSendOutput(handle, params.json);
  return CLI_EXIT_OK;
};

export const runSendCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string", multiple: true },
      all: { type: "boolean", default: false },
      stdin: { type: "boolean", default: false },
      title: { type: "string" },
      source: { type: "string" },
      level: { type: "string" },
      field: { type: "string", multiple: true },
      silent: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      file: { type: "string" },
      photo: { type: "string" },
      caption: { type: "string" },
      buttons: { type: "string" },
      ttl: { type: "string" },
      "no-unreplied": { type: "boolean", default: false },
      "dedupe-key": { type: "string" },
      cooldown: { type: "string" },
      oversize: { type: "string" },
      "reply-to": { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  const v = parsed.values;
  const { targets, isBroadcast } = resolveSendTargets(v.to, v.all);
  const client = createClient(buildClientConfigFromGlobals(globals));
  const sharedOpts = {
    level: parseAlertLevel(v.level),
    source: v.source,
    silent: v.silent || undefined,
    force: v.force || undefined,
    dedupeKey: v["dedupe-key"],
    cooldownMs: parseOptionalDurationMs(v.cooldown, "--cooldown"),
    buttons: parseButtonSpecs(v.buttons),
    ttlMs: parseOptionalDurationMs(v.ttl, "--ttl"),
    allowUnreplied: v["no-unreplied"] ? false : undefined,
    replyToMessageId: parsePositiveIntFlag(v["reply-to"], "--reply-to"),
  };

  if (v.file !== undefined && v.photo !== undefined) {
    throw createValidationError("Cannot specify both --file and --photo.");
  }

  const filePath = v.photo ?? v.file;
  if (filePath !== undefined) {
    return await handleSendFileBranch({
      client,
      filePath,
      isPhoto: v.photo !== undefined,
      captionFlag: v.caption,
      positionals: parsed.positionals,
      sharedOpts,
      targets,
      isBroadcast,
      all: v.all,
      json: globals.json,
    });
  }

  const text = await readSendTextOrThrow(parsed.positionals, v.stdin);

  const sendOpts = {
    ...sharedOpts,
    title: v.title,
    fields: parseKeyValueFields(v.field),
    oversizeMode: parseOversizeMode(v.oversize),
  };

  if (isBroadcast) {
    const result = await client.broadcast(text, {
      ...sendOpts,
      to: v.all ? undefined : targets,
      all: v.all || undefined,
    });
    emitBroadcastOutput(result, globals.json);
    return CLI_EXIT_OK;
  }

  const handle = await client.send(text, {
    ...sendOpts,
    to: requireSingleTarget(targets),
  });
  emitSendOutput(handle, globals.json);
  return CLI_EXIT_OK;
};

export const runAskCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
      buttons: { type: "string" },
      match: { type: "string", multiple: true },
      regex: { type: "string" },
      "case-sensitive": { type: "boolean", default: false },
      "on-mismatch": { type: "string" },
      "max-reprompts": { type: "string" },
      timeout: { type: "string" },
      ttl: { type: "string" },
      "no-unreplied": { type: "boolean", default: false },
      source: { type: "string" },
      silent: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const question = parsed.positionals.join(" ").trim();
  if (question.length === 0) {
    throw createValidationError(
      "Question text is required for `pulsegram ask`."
    );
  }

  const v = parsed.values;
  if (v.to === undefined) {
    throw createValidationError(
      "Missing target receiver. Pass --to <id|@username> to `pulsegram ask`."
    );
  }
  const to = parseReceiverTarget(v.to, "--to");
  const caseSensitive = v["case-sensitive"];
  const client = createClient(buildClientConfigFromGlobals(globals));
  const result = await withSignalAbort(
    async (signal) =>
      await client.ask(question, {
        to,
        buttons: parseButtonSpecs(v.buttons),
        match: buildMatchSpec(v.match, v.regex, caseSensitive),
        caseSensitive: caseSensitive || undefined,
        onMismatch: parseOnMismatch(v["on-mismatch"]),
        maxReprompts: parsePositiveIntFlag(
          v["max-reprompts"],
          "--max-reprompts"
        ),
        timeoutMs: parseOptionalDurationMs(v.timeout, "--timeout") ?? 60_000,
        ttlMs: parseOptionalDurationMs(v.ttl, "--ttl"),
        allowUnreplied: v["no-unreplied"] ? false : undefined,
        source: v.source,
        silent: v.silent || undefined,
        signal,
      })
  );

  if (globals.json) {
    printJson(result);
  } else {
    writeStdout(formatAskResultHuman(result));
  }
  return askResultToExitCode(result);
};

export const runWaitCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
      timeout: { type: "string" },
      match: { type: "string", multiple: true },
      regex: { type: "string" },
      "case-sensitive": { type: "boolean", default: false },
      "no-unreplied": { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const rawTarget = parsed.positionals.at(0)?.trim();
  if (rawTarget === undefined || rawTarget.length === 0) {
    throw createValidationError(
      "Target prompt ID or Telegram message ID is required for `pulsegram wait`."
    );
  }

  const target: string | number = NUMERIC_ID_REGEX.test(rawTarget)
    ? Number(rawTarget)
    : rawTarget;

  const v = parsed.values;
  const to = v.to === undefined ? undefined : parseReceiverTarget(v.to, "--to");
  const caseSensitive = v["case-sensitive"];
  const client = createClient(buildClientConfigFromGlobals(globals));
  const result = await withSignalAbort(
    async (signal) =>
      await client.waitForReply(target, {
        to,
        timeoutMs: parseOptionalDurationMs(v.timeout, "--timeout") ?? 30_000,
        match: buildMatchSpec(v.match, v.regex, caseSensitive),
        caseSensitive: caseSensitive || undefined,
        allowUnreplied: v["no-unreplied"] ? false : undefined,
        signal,
      })
  );

  if (globals.json) {
    printJson(result);
  } else {
    writeStdout(formatAskResultHuman(result));
  }
  return askResultToExitCode(result);
};

export const runMessagesCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
      direction: { type: "string" },
      limit: { type: "string" },
      since: { type: "string" },
    },
    allowPositionals: false,
    strict: true,
  });

  const dirRaw = parsed.values.direction;
  if (
    dirRaw !== undefined &&
    dirRaw !== "inbound" &&
    dirRaw !== "outbound" &&
    dirRaw !== "all"
  ) {
    throw createValidationError(
      `Invalid --direction "${dirRaw}" (expected inbound, outbound, or all)`
    );
  }

  const sinceDurationMs = parseOptionalDurationMs(
    parsed.values.since,
    "--since"
  );
  const sinceMs =
    sinceDurationMs === undefined ? undefined : Date.now() - sinceDurationMs;
  const limit = parsePositiveIntFlag(parsed.values.limit, "--limit") ?? 20;

  const to =
    parsed.values.to === undefined
      ? undefined
      : parseReceiverTarget(parsed.values.to, "--to");
  const client = createClient(buildClientConfigFromGlobals(globals));
  const messages = await client.getMessages({
    to,
    direction:
      dirRaw === "inbound" || dirRaw === "outbound" ? dirRaw : undefined,
    limit,
    sinceMs,
  });

  if (globals.json) {
    printJson({ count: messages.length, messages });
  } else {
    writeStdout(formatMessagesHuman(messages));
  }
  return CLI_EXIT_OK;
};

export const runEditCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
      plain: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  const tgId = parsePositiveIntFlag(
    parsed.positionals.at(0),
    "<telegramMessageId>"
  );
  const text = parsed.positionals.slice(1).join(" ").trim();
  if (tgId === undefined || text.length === 0) {
    throw createValidationError(
      "Usage: pulsegram edit <telegramMessageId> <text> --to <id|@username>"
    );
  }
  if (parsed.values.to === undefined) {
    throw createValidationError(
      "Missing target receiver. Pass --to <id|@username> to `pulsegram edit`."
    );
  }
  const to = parseReceiverTarget(parsed.values.to, "--to");

  const client = createClient(buildClientConfigFromGlobals(globals));
  await client.editMessage(tgId, text, {
    to,
    parseMode: parsed.values.plain ? null : "HTML",
  });

  if (globals.json) {
    printJson({ ok: true, telegramMessageId: tgId });
  } else {
    writeStdout(`Edited message #${String(tgId)}.`);
  }
  return CLI_EXIT_OK;
};

export const runDeleteCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  const tgId = parsePositiveIntFlag(
    parsed.positionals.at(0),
    "<telegramMessageId>"
  );
  if (tgId === undefined) {
    throw createValidationError(
      "Usage: pulsegram delete <telegramMessageId> --to <id|@username>"
    );
  }
  if (parsed.values.to === undefined) {
    throw createValidationError(
      "Missing target receiver. Pass --to <id|@username> to `pulsegram delete`."
    );
  }
  const to = parseReceiverTarget(parsed.values.to, "--to");

  const client = createClient(buildClientConfigFromGlobals(globals));
  await client.deleteMessage(tgId, { to });

  if (globals.json) {
    printJson({ ok: true, telegramMessageId: tgId, to });
  } else {
    writeStdout(`Deleted message #${String(tgId)} (chat ${String(to)}).`);
  }
  return CLI_EXIT_OK;
};

export const runCancelCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      to: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  const target = parsed.positionals.at(0)?.trim();
  if (target === undefined || target.length === 0) {
    throw createValidationError(
      "Usage: pulsegram cancel <promptId|shortId|all> [--to <id|@username>]"
    );
  }

  const client = createClient(buildClientConfigFromGlobals(globals));
  if (target.toLowerCase() === "all") {
    const to =
      parsed.values.to === undefined
        ? undefined
        : parseReceiverTarget(parsed.values.to, "--to");
    const res = await client.cancelAllPrompts(
      to === undefined ? undefined : { to }
    );
    if (globals.json) {
      printJson(res);
    } else {
      writeStdout(`Cancelled ${String(res.cancelledCount)} pending prompt(s).`);
    }
    return CLI_EXIT_OK;
  }

  const prompt = await client.cancelPrompt(target);
  if (globals.json) {
    printJson({ cancelled: prompt.status === "cancelled", prompt });
  } else {
    writeStdout(formatPromptHuman(prompt));
  }
  return CLI_EXIT_OK;
};

export const runReceiversCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: { ...GLOBAL_OPTIONS_SPEC },
    allowPositionals: true,
    strict: true,
  });

  const action = parsed.positionals.at(0) ?? "list";
  const client = createClient(buildClientConfigFromGlobals(globals));

  switch (action) {
    case "list": {
      const receivers = await client.listReceivers();
      if (globals.json) {
        printJson({ count: receivers.length, receivers });
      } else {
        writeStdout(formatReceiversHuman(receivers));
      }
      return CLI_EXIT_OK;
    }
    case "remove": {
      const rawTarget = parsed.positionals.at(1);
      if (rawTarget === undefined || rawTarget.trim().length === 0) {
        throw createValidationError(
          "Usage: pulsegram receivers remove <id|@username>"
        );
      }
      const target = parseReceiverTarget(rawTarget, "<id|@username>");
      const result = await client.removeReceiver(target);
      if (globals.json) {
        printJson(result);
      } else {
        writeStdout(
          result.removed
            ? `Removed receiver ${String(result.receiver.userId)}${result.receiver.username === null ? "" : ` (@${result.receiver.username})`}.`
            : `Receiver ${String(target)} was not registered.`
        );
      }
      return CLI_EXIT_OK;
    }
    default: {
      throw createValidationError(
        "Usage: pulsegram receivers <list|remove <id|@username>>"
      );
    }
  }
};

export const runAdminCommand = (
  argv: readonly string[],
  globals: GlobalCliFlags
): number => {
  const parsed = parseArgs({
    args: [...argv],
    options: { ...GLOBAL_OPTIONS_SPEC },
    allowPositionals: true,
    strict: true,
  });

  const action = parsed.positionals.at(0) ?? "show";
  const clientCfg = buildClientConfigFromGlobals(globals);
  const config = resolveConfig(clientCfg, { requireAuth: false });
  const envAdmin = process.env.PULSEGRAM_ADMIN_USER_ID?.trim();
  const hasEnvAdmin = envAdmin !== undefined && envAdmin.length > 0;
  const envOverrideNote = hasEnvAdmin
    ? "\nNote: PULSEGRAM_ADMIN_USER_ID is set in your environment and takes precedence over config.json."
    : "";

  switch (action) {
    case "show": {
      let source: string | null = null;
      if (hasEnvAdmin) {
        source = "env";
      } else if (config.adminUserId !== undefined) {
        source = "config.json";
      }
      if (globals.json) {
        printJson({
          adminUserId: config.adminUserId ?? null,
          source,
        });
      } else if (config.adminUserId === undefined) {
        writeStdout(
          "No bot admin configured. Run `pulsegram admin set <userId>` or set PULSEGRAM_ADMIN_USER_ID."
        );
      } else {
        writeStdout(
          `Bot admin user ID: ${String(config.adminUserId)} (source: ${source ?? "config"})`
        );
      }
      return CLI_EXIT_OK;
    }
    case "set": {
      const rawUserId = parsed.positionals.at(1);
      const userId = parsePositiveIntFlag(rawUserId, "<userId>");
      if (userId === undefined) {
        throw createValidationError("Usage: pulsegram admin set <userId>");
      }
      const existing = loadConfigFile(config.dataDir);
      const savedPath = saveConfigFile(config.dataDir, {
        ...existing,
        adminUserId: userId,
      });
      if (globals.json) {
        printJson({ ok: true, adminUserId: userId, configPath: savedPath });
      } else {
        writeStdout(
          `Set bot admin user ID to ${String(userId)} in ${savedPath}. Restart the daemon if running to apply.${envOverrideNote}`
        );
      }
      return CLI_EXIT_OK;
    }
    case "clear": {
      const configPath = getConfigFilePath(config.dataDir);
      if (!existsSync(configPath)) {
        if (globals.json) {
          printJson({ ok: true, adminUserId: null, configPath: null });
        } else {
          writeStdout(
            `No config.json found at ${configPath}; nothing to clear.${envOverrideNote}`
          );
        }
        return CLI_EXIT_OK;
      }
      const existing = loadConfigFile(config.dataDir);
      const { adminUserId: _removed, ...rest } = existing;
      const savedPath = saveConfigFile(config.dataDir, rest);
      if (globals.json) {
        printJson({ ok: true, adminUserId: null, configPath: savedPath });
      } else {
        writeStdout(
          `Cleared bot admin user ID in ${savedPath}. Restart the daemon if running to apply.${envOverrideNote}`
        );
      }
      return CLI_EXIT_OK;
    }
    default: {
      throw createValidationError(
        "Usage: pulsegram admin <show|set <userId>|clear>"
      );
    }
  }
};

const runDaemonStart = async (
  foreground: boolean,
  globals: GlobalCliFlags,
  extensionPath?: string
): Promise<number> => {
  const clientCfg = buildClientConfigFromGlobals(globals);
  const config = resolveConfig(clientCfg);

  let extension: BotExtension | undefined;
  let resolvedExtensionPath: string | undefined;
  if (extensionPath !== undefined && extensionPath.trim().length > 0) {
    resolvedExtensionPath = path.resolve(extensionPath.trim());
    if (foreground) {
      extension = await loadBotExtensionFromFile(resolvedExtensionPath);
    } else {
      if (!existsSync(resolvedExtensionPath)) {
        throw createConfigError(
          `Bot extension file not found: ${resolvedExtensionPath}`
        );
      }
      const stat = statSync(resolvedExtensionPath);
      if (!stat.isFile()) {
        throw createConfigError(
          `Bot extension path is not a regular file: ${resolvedExtensionPath}`
        );
      }
    }
  }

  if (foreground) {
    const cliEntry = resolveCurrentCliEntry();
    if (NPX_CACHE_REGEX.test(cliEntry)) {
      writeStderr(
        "Note: Running foreground daemon from an ephemeral npx cache path. For long-running 24/7 use, install pulsegram globally or pin a local installation."
      );
    }
    const secrets = [config.botToken];
    if (config.hubSecret !== undefined) {
      secrets.push(config.hubSecret);
    }
    if (
      config.registrationPassword !== undefined &&
      config.registrationPassword.length > 0
    ) {
      secrets.push(config.registrationPassword);
    }
    const logger = createLogger({
      scope: "pulsegram-hub",
      level: "info",
      secrets,
    });
    if (resolvedExtensionPath !== undefined) {
      logger.info("Loaded bot extension module", {
        extensionPath: resolvedExtensionPath,
      });
    }
    const daemon = await startHubDaemon({ config, logger, extension });
    logger.info("Hub daemon started", {
      hubUrl: daemon.hubUrl,
      pid: process.pid,
    });
    await waitForDaemonExit(daemon.closed);
    logger.info("Shutting down hub daemon");
    await daemon.close();
    return CLI_EXIT_OK;
  }

  const health = await ensureDaemonRunning(config, {
    cliEntryPath: resolveCurrentCliEntry(),
    extensionPath: resolvedExtensionPath,
  });
  if (globals.json) {
    printJson({ running: true, hubUrl: config.hubUrl, ...health });
  } else {
    writeStdout(
      `Hub daemon running at ${config.hubUrl} (pid=${String(health.pid)}, v${health.version}).`
    );
  }
  return CLI_EXIT_OK;
};

export const runDaemonCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      foreground: { type: "boolean", default: false },
      extension: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });

  const action = parsed.positionals.at(0) ?? "";
  const clientCfg = buildClientConfigFromGlobals(globals);
  const rawExtension =
    parsed.values.extension ?? process.env.PULSEGRAM_BOT_EXTENSION;
  const extensionPath =
    rawExtension !== undefined && rawExtension.trim().length > 0
      ? rawExtension.trim()
      : undefined;

  switch (action) {
    case "start": {
      return await runDaemonStart(
        parsed.values.foreground,
        globals,
        extensionPath
      );
    }
    case "stop": {
      const config = resolveConfig(clientCfg, { requireAuth: false });
      const stopped = await stopDaemon(config);
      if (globals.json) {
        printJson({ stopped, hubUrl: config.hubUrl });
      } else {
        writeStdout(
          stopped
            ? `Stopped hub daemon (${config.hubUrl}).`
            : `Hub daemon was not running (${config.hubUrl}).`
        );
      }
      return CLI_EXIT_OK;
    }
    case "status": {
      const config = resolveConfig(clientCfg, { requireAuth: false });
      const status = await getDaemonStatus(config);
      let hubStatus: HubStatusResponse | null = null;
      if (status.running) {
        const secret =
          config.hubSecret ?? readHubSecretIfExists(config.dataDir);
        if (secret !== undefined) {
          try {
            hubStatus = await createHubHttpClient({
              ...config,
              hubSecret: secret,
            }).status();
          } catch {
            // Optional enriched status
          }
        }
      }
      if (globals.json) {
        printJson({ ...status, hubStatus });
      } else {
        writeStdout(formatDaemonStatusHuman(status, hubStatus));
      }
      return CLI_EXIT_OK;
    }
    case "restart": {
      const noAuthConfig = resolveConfig(clientCfg, { requireAuth: false });
      await stopDaemon(noAuthConfig);
      return await runDaemonStart(
        parsed.values.foreground,
        globals,
        extensionPath
      );
    }
    default: {
      throw createValidationError(
        "Usage: pulsegram daemon <start|stop|status|restart> [--foreground] [--extension <path>]"
      );
    }
  }
};

export const runMcpCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  parseArgs({
    args: [...argv],
    options: { ...GLOBAL_OPTIONS_SPEC },
    allowPositionals: false,
    strict: true,
  });

  const clientConfig = buildClientConfigFromGlobals(globals);
  const { startMcpStdioServer } = await import("../mcp/server.js");
  const { close } = await startMcpStdioServer({ clientConfig });

  await waitForMcpShutdown();

  await close();
  return CLI_EXIT_OK;
};
