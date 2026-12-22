#!/usr/bin/env node

import path from "node:path";
import { parseArgs } from "node:util";

import {
  loadConfigFile,
  readHubSecretIfExists,
  resolveDefaultDataDir,
} from "../core/config.js";
import { createValidationError } from "../core/errors.js";
import { PULSEGRAM_VERSION } from "../hub/server.js";
import {
  getCommandHelpText,
  GLOBAL_OPTIONS_SPEC,
  parseMode,
  parsePositiveIntFlag,
  ROOT_HELP_TEXT,
} from "./args.js";
import type { GlobalCliFlags } from "./args.js";
import {
  runAdminCommand,
  runAskCommand,
  runCancelCommand,
  runDaemonCommand,
  runDeleteCommand,
  runEditCommand,
  runMcpCommand,
  runMessagesCommand,
  runReceiversCommand,
  runSendCommand,
  runWaitCommand,
} from "./commands.js";
import { runDoctorCommand } from "./doctor.js";
import { runInitCommand } from "./init.js";
import {
  CLI_EXIT_ERROR,
  CLI_EXIT_OK,
  printError,
  writeStdout,
} from "./output.js";

const extractGlobalFlags = (
  rawArgv: readonly string[]
): {
  readonly command: string | undefined;
  readonly commandArgv: string[];
  readonly globals: GlobalCliFlags;
} => {
  const preParsed = parseArgs({
    args: [...rawArgv],
    options: GLOBAL_OPTIONS_SPEC,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const v = preParsed.values;
  const globals: GlobalCliFlags = {
    json: v.json === true,
    help: v.help === true,
    version: v.version === true,
    dataDir: typeof v["data-dir"] === "string" ? v["data-dir"] : undefined,
    hubUrl: typeof v["hub-url"] === "string" ? v["hub-url"] : undefined,
    hubPort:
      typeof v["hub-port"] === "string"
        ? parsePositiveIntFlag(v["hub-port"], "--hub-port")
        : undefined,
    mode: typeof v.mode === "string" ? parseMode(v.mode) : undefined,
    noSpawn: v["no-spawn"] === true,
    noFallback: v["no-fallback"] === true,
  };

  const firstPositional = preParsed.tokens.find(
    (token) => token.kind === "positional"
  );
  const cutoffIndex = firstPositional?.index ?? rawArgv.length;

  for (const token of preParsed.tokens) {
    if (token.index >= cutoffIndex) {
      break;
    }
    if (token.kind === "option" && !(token.name in GLOBAL_OPTIONS_SPEC)) {
      throw createValidationError(`Unknown option "${token.rawName}"`);
    }
  }

  if (firstPositional === undefined) {
    return { command: undefined, commandArgv: [], globals };
  }

  const commandArgv = [
    ...rawArgv.slice(0, firstPositional.index),
    ...rawArgv.slice(firstPositional.index + 1),
  ];

  return { command: firstPositional.value, commandArgv, globals };
};

const dispatchCommand = async (
  command: string,
  commandArgv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  switch (command) {
    case "init": {
      return await runInitCommand(commandArgv, globals);
    }
    case "send": {
      return await runSendCommand(commandArgv, globals);
    }
    case "ask": {
      return await runAskCommand(commandArgv, globals);
    }
    case "wait": {
      return await runWaitCommand(commandArgv, globals);
    }
    case "messages": {
      return await runMessagesCommand(commandArgv, globals);
    }
    case "edit": {
      return await runEditCommand(commandArgv, globals);
    }
    case "delete": {
      return await runDeleteCommand(commandArgv, globals);
    }
    case "cancel": {
      return await runCancelCommand(commandArgv, globals);
    }
    case "receivers": {
      return await runReceiversCommand(commandArgv, globals);
    }
    case "admin": {
      return runAdminCommand(commandArgv, globals);
    }
    case "daemon": {
      return await runDaemonCommand(commandArgv, globals);
    }
    case "mcp": {
      return await runMcpCommand(commandArgv, globals);
    }
    case "doctor": {
      return await runDoctorCommand(commandArgv, globals);
    }
    default: {
      throw createValidationError(
        `Unknown command "${command}". Run \`pulsegram --help\` for usage.`
      );
    }
  }
};

const collectCliSecrets = (dataDirOverride?: string): string[] => {
  const candidates: (string | undefined)[] = [
    process.env.PULSEGRAM_BOT_TOKEN,
    process.env.PULSEGRAM_HUB_SECRET,
    process.env.PULSEGRAM_REGISTER_PASSWORD,
  ];
  const dataDir =
    dataDirOverride === undefined
      ? resolveDefaultDataDir(process.env)
      : path.resolve(dataDirOverride);
  try {
    const fileCfg = loadConfigFile(dataDir);
    candidates.push(fileCfg.botToken, fileCfg.hubSecret);
  } catch {
    // Ignore missing or corrupted config while collecting secrets for redaction
  }
  try {
    candidates.push(readHubSecretIfExists(dataDir));
  } catch {
    // Ignore unreadable secret file
  }
  return candidates.filter((s): s is string => s !== undefined && s.length > 0);
};

const runCli = async (rawArgv: readonly string[]): Promise<number> => {
  let jsonMode = rawArgv.includes("--json");
  let resolvedDataDir: string | undefined;
  try {
    const { command, commandArgv, globals } = extractGlobalFlags(rawArgv);
    jsonMode = globals.json;
    resolvedDataDir = globals.dataDir;

    if (globals.version && command === undefined) {
      writeStdout(PULSEGRAM_VERSION);
      return CLI_EXIT_OK;
    }

    if (globals.help) {
      writeStdout(
        command === undefined ? ROOT_HELP_TEXT : getCommandHelpText(command)
      );
      return CLI_EXIT_OK;
    }

    if (command === undefined) {
      if (rawArgv.length > 0) {
        // Strictly validate so unknown root flags fail with exit code 1
        parseArgs({
          args: [...rawArgv],
          options: GLOBAL_OPTIONS_SPEC,
          allowPositionals: false,
          strict: true,
        });
      }
      writeStdout(ROOT_HELP_TEXT);
      return CLI_EXIT_OK;
    }

    return await dispatchCommand(command, commandArgv, globals);
  } catch (error) {
    printError(error, jsonMode, collectCliSecrets(resolvedDataDir));
    return CLI_EXIT_ERROR;
  }
};

const exitCode = await runCli(process.argv.slice(2));
process.exitCode = exitCode;
