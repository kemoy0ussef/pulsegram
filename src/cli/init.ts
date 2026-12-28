import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";

import {
  DEFAULT_API_BASE_URL,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  formatHostForUrl,
  getConfigFilePath,
  resolveConfig,
  resolveDefaultDataDir,
  saveConfigFile,
} from "../core/config.js";
import { createConfigError } from "../core/errors.js";
import { hashPassword } from "../core/password.js";
import type {
  PulsegramFileConfig,
  ResolvedPulsegramConfig,
} from "../core/types.js";
import { getDatabasePath, openPulsegramDatabase } from "../db/database.js";
import { createRepositories } from "../db/repositories.js";
import {
  REGISTRATION_PASSWORD_BASE_FINGERPRINT_STATE_KEY,
  REGISTRATION_PASSWORD_HASH_STATE_KEY,
} from "../hub/router.js";
import { TelegramClient } from "../telegram/client.js";
import {
  buildClientConfigFromGlobals,
  GLOBAL_OPTIONS_SPEC,
  parsePositiveIntFlag,
} from "./args.js";
import type { GlobalCliFlags } from "./args.js";
import { CLI_EXIT_OK, printJson, writeStderr, writeStdout } from "./output.js";

const promptLine = async (question: string): Promise<string> => {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(question);
    return answer.trim();
  } finally {
    rl.close();
  }
};

const createSilentWritable = (): Writable =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

const promptHiddenLine = async (question: string): Promise<string> => {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    return await promptLine(question);
  }
  const rl = createInterface({
    input: stdin,
    output: createSilentWritable(),
    terminal: true,
  });
  try {
    stderr.write(question);
    const answer = await rl.question("");
    stderr.write("\n");
    return answer.trim();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      stderr.write("\n");
      throw createConfigError("Aborted.", { cause: error });
    }
    throw error;
  } finally {
    rl.close();
  }
};

const confirmOverwriteIfNeeded = async (
  configPath: string,
  force: boolean,
  jsonMode: boolean
): Promise<boolean> => {
  if (!existsSync(configPath) || force) {
    return true;
  }
  if (!process.stdin.isTTY || jsonMode) {
    throw createConfigError(
      `Config file already exists at ${configPath}. Pass --force to overwrite.`
    );
  }
  const answer = await promptLine(
    `Config already exists at ${configPath}. Overwrite? [y/N]: `
  );
  const normalized = answer.toLowerCase();
  if (normalized !== "y" && normalized !== "yes") {
    writeStderr("Aborted.");
    return false;
  }
  return true;
};

const resolveInitBotToken = async (
  flagToken: string | undefined,
  fallbackToken: string
): Promise<string> => {
  let token = flagToken?.trim();
  if ((token === undefined || token.length === 0) && process.stdin.isTTY) {
    token = await promptLine(
      "Enter your Telegram Bot Token (from @BotFather): "
    );
  }
  const finalToken =
    token !== undefined && token.length > 0 ? token : fallbackToken;
  if (finalToken.length === 0) {
    throw createConfigError(
      "Missing Telegram bot token. Pass --token <botToken> or run interactively."
    );
  }
  return finalToken;
};

const resolveInitPassword = async (
  flagPassword: string | undefined,
  envPassword: string | undefined
): Promise<string> => {
  const explicit = flagPassword?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return explicit;
  }
  const fromEnv = envPassword?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  if (process.stdin.isTTY) {
    const first = await promptHiddenLine(
      "Set a registration password for users to enter on /start: "
    );
    if (first.length === 0) {
      throw createConfigError("Registration password cannot be empty.");
    }
    const second = await promptHiddenLine("Confirm registration password: ");
    if (first !== second) {
      throw createConfigError("Passwords do not match.");
    }
    return first;
  }
  throw createConfigError(
    "Missing registration password. Pass --password <password>, set PULSEGRAM_REGISTER_PASSWORD, or run interactively."
  );
};

const resolveInitAdminUserId = async (
  flagAdmin: string | undefined,
  fallbackAdmin: number | undefined
): Promise<number | undefined> => {
  if (flagAdmin !== undefined) {
    return parsePositiveIntFlag(flagAdmin, "--admin");
  }
  if (fallbackAdmin !== undefined) {
    return fallbackAdmin;
  }
  if (process.stdin.isTTY) {
    const raw = await promptLine(
      "Optional admin Telegram user ID (press Enter to skip): "
    );
    if (raw.length > 0) {
      return parsePositiveIntFlag(raw, "--admin");
    }
  }
  return undefined;
};

const resolveInitConfig = (
  clientCfg: ReturnType<typeof buildClientConfigFromGlobals>,
  globals: GlobalCliFlags,
  dataDir: string,
  force: boolean
): ResolvedPulsegramConfig => {
  try {
    return resolveConfig(clientCfg, { requireAuth: false });
  } catch (error) {
    if (!force) {
      throw error;
    }
    const fallbackPort = globals.hubPort ?? DEFAULT_HUB_PORT;
    const fallbackHost = process.env.PULSEGRAM_HUB_HOST ?? DEFAULT_HUB_HOST;
    const fallbackHubUrl =
      globals.hubUrl ??
      process.env.PULSEGRAM_HUB_URL ??
      `http://${formatHostForUrl(fallbackHost)}:${String(fallbackPort)}`;
    const rawEnvAdmin = process.env.PULSEGRAM_ADMIN_USER_ID?.trim();
    const fallbackAdminUserId =
      rawEnvAdmin !== undefined && rawEnvAdmin.length > 0
        ? parsePositiveIntFlag(rawEnvAdmin, "PULSEGRAM_ADMIN_USER_ID")
        : undefined;
    return {
      botToken: process.env.PULSEGRAM_BOT_TOKEN?.trim() ?? "",
      registrationPassword: process.env.PULSEGRAM_REGISTER_PASSWORD?.trim(),
      registrationPasswordHash: undefined,
      adminUserId: fallbackAdminUserId,
      hubHost: fallbackHost,
      hubPort: fallbackPort,
      hubUrl: fallbackHubUrl,
      hubSecret: process.env.PULSEGRAM_HUB_SECRET?.trim(),
      dataDir,
      apiBaseUrl: process.env.PULSEGRAM_API_BASE_URL ?? DEFAULT_API_BASE_URL,
      isLocalHub: true,
    };
  }
};

export const runInitCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      ...GLOBAL_OPTIONS_SPEC,
      token: { type: "string" },
      password: { type: "string" },
      admin: { type: "string" },
      port: { type: "string" },
      force: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  const clientCfg = buildClientConfigFromGlobals(globals);
  const { force } = parsed.values;
  const dataDir =
    clientCfg.dataDir === undefined
      ? resolveDefaultDataDir(process.env)
      : path.resolve(clientCfg.dataDir);
  const configPath = getConfigFilePath(dataDir);

  if (!(await confirmOverwriteIfNeeded(configPath, force, globals.json))) {
    return CLI_EXIT_OK;
  }

  const resolved = resolveInitConfig(clientCfg, globals, dataDir, force);

  const botToken = await resolveInitBotToken(
    parsed.values.token,
    resolved.botToken
  );
  const password = await resolveInitPassword(
    parsed.values.password,
    resolved.registrationPassword
  );
  const adminUserId = await resolveInitAdminUserId(
    parsed.values.admin,
    resolved.adminUserId
  );

  const telegram = new TelegramClient({
    botToken,
    apiBaseUrl: resolved.apiBaseUrl,
  });
  const me = await telegram.getMe();

  const explicitPort = parsePositiveIntFlag(parsed.values.port, "--port");
  const hubPort = explicitPort ?? globals.hubPort ?? resolved.hubPort;
  const registrationPasswordHash = hashPassword(password);

  const fileConfig: PulsegramFileConfig = {
    botToken,
    registrationPasswordHash,
    ...(adminUserId === undefined ? {} : { adminUserId }),
    hubPort,
  };
  const savedPath = saveConfigFile(resolved.dataDir, fileConfig);

  if (existsSync(getDatabasePath(resolved.dataDir))) {
    const db = openPulsegramDatabase(resolved.dataDir, {
      checkpointOnClose: false,
    });
    try {
      const repos = createRepositories(db);
      repos.deleteState(REGISTRATION_PASSWORD_HASH_STATE_KEY);
      repos.deleteState(REGISTRATION_PASSWORD_BASE_FINGERPRINT_STATE_KEY);
    } finally {
      db.close();
    }
  }

  const summary = {
    ok: true,
    configPath: savedPath,
    botId: me.id,
    botUsername: me.username ?? null,
    passwordConfigured: true,
    adminUserId: adminUserId ?? null,
    hubPort,
  };

  if (globals.json) {
    printJson(summary);
  } else {
    const botLabel =
      me.username === undefined ? String(me.id) : `@${me.username}`;
    const lines = [
      `Configured pulsegram for ${botLabel} with password-protected self-registration.`,
      ...(adminUserId === undefined
        ? []
        : [`Configured bot admin user ID: ${String(adminUserId)}`]),
      `Saved config to ${savedPath}`,
      `Start the daemon with \`pulsegram daemon start\`, then have users send /start to ${botLabel} and enter the password.`,
    ];
    writeStdout(lines.join("\n"));
  }

  return CLI_EXIT_OK;
};
