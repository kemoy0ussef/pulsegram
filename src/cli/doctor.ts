import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { parseArgs } from "node:util";

import {
  getConfigFilePath,
  readHubSecretIfExists,
  resolveConfig,
} from "../core/config.js";
import { redactSecrets } from "../core/logger.js";
import { hasRegistrationPassword } from "../core/password.js";
import { getDatabasePath, openPulsegramDatabase } from "../db/database.js";
import { createRepositories } from "../db/repositories.js";
import {
  getHubHealthTimeoutMs,
  probeHubHealthWithReason,
} from "../hub/lifecycle.js";
import { REGISTRATION_PASSWORD_HASH_STATE_KEY } from "../hub/router.js";
import { createHubHttpClient } from "../sdk/hub-client.js";
import { TelegramClient } from "../telegram/client.js";
import { buildClientConfigFromGlobals, GLOBAL_OPTIONS_SPEC } from "./args.js";
import type { GlobalCliFlags } from "./args.js";
import {
  CLI_EXIT_ERROR,
  CLI_EXIT_OK,
  printJson,
  writeStdout,
} from "./output.js";

type CheckStatus = "ok" | "warn" | "fail";

interface DoctorCheck {
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

const formatStatusBadge = (status: CheckStatus): string => {
  switch (status) {
    case "ok": {
      return "[OK]";
    }
    case "warn": {
      return "[WARN]";
    }
    case "fail": {
      return "[FAIL]";
    }
    default: {
      return "[INFO]";
    }
  }
};

const isNodeVersionSupported = (version: string): boolean => {
  const parts = version.split(".").map(Number);
  const major = parts.at(0) ?? 0;
  const minor = parts.at(1) ?? 0;
  if (major > 22) {
    return true;
  }
  return major === 22 && minor >= 13;
};

const checkSqliteSupport = async (): Promise<DoctorCheck> => {
  try {
    const sqlite = await import("node:sqlite");
    const db = new sqlite.DatabaseSync(":memory:");
    try {
      db.prepare("SELECT 1 AS ok").get();
    } finally {
      db.close();
    }
    return {
      name: "sqlite",
      status: "ok",
      detail: "node:sqlite DatabaseSync available",
    };
  } catch (error) {
    return {
      name: "sqlite",
      status: "fail",
      detail: `node:sqlite unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const checkDataDir = (dataDir: string): DoctorCheck => {
  try {
    mkdirSync(dataDir, { recursive: true });
    accessSync(dataDir, constants.W_OK);
    const configPath = getConfigFilePath(dataDir);
    const configExists = existsSync(configPath);
    return {
      name: "data_dir",
      status: "ok",
      detail: `${dataDir} (writable, config.json ${configExists ? "present" : "not found"})`,
    };
  } catch (error) {
    return {
      name: "data_dir",
      status: "fail",
      detail: `Data directory not writable (${dataDir}): ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const checkBotToken = async (
  botToken: string,
  apiBaseUrl: string,
  secrets: readonly string[]
): Promise<DoctorCheck> => {
  if (botToken.length === 0) {
    return {
      name: "bot_token",
      status: "fail",
      detail: "Missing PULSEGRAM_BOT_TOKEN (run `pulsegram init`)",
    };
  }
  try {
    const telegram = new TelegramClient({ botToken, apiBaseUrl });
    const me = await telegram.getMe();
    const label = me.username === undefined ? String(me.id) : `@${me.username}`;
    return {
      name: "bot_token",
      status: "ok",
      detail: `Valid bot token (${label})`,
    };
  } catch (error) {
    const msg = redactSecrets(
      error instanceof Error ? error.message : String(error),
      secrets
    );
    return {
      name: "bot_token",
      status: "fail",
      detail: `Telegram getMe failed: ${msg}`,
    };
  }
};

const checkHubDaemon = async (
  config: ReturnType<typeof resolveConfig>,
  secrets: readonly string[]
): Promise<DoctorCheck> => {
  const probe = await probeHubHealthWithReason(
    config.hubUrl,
    getHubHealthTimeoutMs(config.hubUrl)
  );
  if (!probe.ok) {
    if (!config.isLocalHub) {
      return {
        name: "hub_daemon",
        status: "fail",
        detail: `Unreachable at ${config.hubUrl}: ${redactSecrets(probe.detail, secrets)}`,
      };
    }
    return {
      name: "hub_daemon",
      status: "warn",
      detail: `Not running at ${config.hubUrl} (will auto-spawn when needed)`,
    };
  }
  const { health } = probe;

  const secret = config.hubSecret ?? readHubSecretIfExists(config.dataDir);
  if (secret === undefined) {
    return {
      name: "hub_daemon",
      status: "ok",
      detail: `Running at ${config.hubUrl} (pid=${String(health.pid)}, v${health.version})`,
    };
  }

  try {
    const hub = createHubHttpClient({ ...config, hubSecret: secret });
    const status = await hub.status();
    if (status.conflict) {
      return {
        name: "hub_daemon",
        status: "fail",
        detail: `Running at ${config.hubUrl} with Telegram 409 Conflict (${redactSecrets(status.lastError ?? "another poller active", secrets)})`,
      };
    }
    return {
      name: "hub_daemon",
      status: "ok",
      detail: `Running at ${config.hubUrl} (pid=${String(health.pid)}, polling=${String(status.polling)}, pending=${String(status.pendingPrompts)})`,
    };
  } catch (error) {
    const msg = redactSecrets(
      error instanceof Error ? error.message : String(error),
      secrets
    );
    return {
      name: "hub_daemon",
      status: "warn",
      detail: `Health OK at ${config.hubUrl} (pid=${String(health.pid)}), status check failed: ${msg}`,
    };
  }
};

export const runDoctorCommand = async (
  argv: readonly string[],
  globals: GlobalCliFlags
): Promise<number> => {
  parseArgs({
    args: [...argv],
    options: GLOBAL_OPTIONS_SPEC,
    allowPositionals: false,
    strict: true,
  });
  const clientCfg = buildClientConfigFromGlobals(globals);
  const config = resolveConfig(clientCfg, { requireAuth: false });

  const secrets: string[] = [];
  if (config.botToken.length > 0) {
    secrets.push(config.botToken);
  }
  if (config.hubSecret !== undefined && config.hubSecret.length > 0) {
    secrets.push(config.hubSecret);
  }
  if (
    config.registrationPassword !== undefined &&
    config.registrationPassword.length > 0
  ) {
    secrets.push(config.registrationPassword);
  }

  const nodeVer = process.versions.node;
  const nodeCheck: DoctorCheck = isNodeVersionSupported(nodeVer)
    ? {
        name: "node_version",
        status: "ok",
        detail: `Node.js v${nodeVer} (>= 22.13.0)`,
      }
    : {
        name: "node_version",
        status: "fail",
        detail: `Node.js v${nodeVer} is below required >= 22.13.0`,
      };

  const sqliteCheck = await checkSqliteSupport();
  const dataDirCheck = checkDataDir(config.dataDir);
  const tokenCheck = await checkBotToken(
    config.botToken,
    config.apiBaseUrl,
    secrets
  );
  let receiversCheck: DoctorCheck;
  let hasDbPasswordHash = false;
  try {
    if (existsSync(getDatabasePath(config.dataDir))) {
      const db = openPulsegramDatabase(config.dataDir, {
        checkpointOnClose: false,
      });
      try {
        const repos = createRepositories(db);
        const storedHash = repos.getState(REGISTRATION_PASSWORD_HASH_STATE_KEY);
        hasDbPasswordHash = storedHash !== null && storedHash.length > 0;
        const count = repos.countReceivers();
        receiversCheck =
          count > 0
            ? {
                name: "receivers",
                status: "ok",
                detail: `${String(count)} registered receiver(s)`,
              }
            : {
                name: "receivers",
                status: "warn",
                detail:
                  "0 registered receivers yet (send /start + password to the bot)",
              };
      } finally {
        db.close();
      }
    } else {
      receiversCheck = {
        name: "receivers",
        status: "warn",
        detail:
          "0 registered receivers yet (start the daemon and send /start + password to the bot)",
      };
    }
  } catch (error) {
    receiversCheck = {
      name: "receivers",
      status: "fail",
      detail: `Failed to read receivers database: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let passwordCheck: DoctorCheck;
  if (hasRegistrationPassword(config)) {
    passwordCheck = {
      name: "registration_password",
      status: "ok",
      detail:
        config.registrationPassword === undefined
          ? "Configured (hashed in config.json)"
          : "Configured via PULSEGRAM_REGISTER_PASSWORD",
    };
  } else if (hasDbPasswordHash) {
    passwordCheck = {
      name: "registration_password",
      status: "ok",
      detail: "Configured (hashed in SQLite bot_state)",
    };
  } else if (
    process.env.PULSEGRAM_BOT_EXTENSION !== undefined &&
    process.env.PULSEGRAM_BOT_EXTENSION.trim().length > 0
  ) {
    passwordCheck = {
      name: "registration_password",
      status: "warn",
      detail:
        "No registration password set; assuming PULSEGRAM_BOT_EXTENSION handles registration (e.g. open mode or beforeRegister)",
    };
  } else {
    passwordCheck = {
      name: "registration_password",
      status: "fail",
      detail:
        "Missing registration password (run `pulsegram init` or set PULSEGRAM_REGISTER_PASSWORD)",
    };
  }

  const hubCheck = await checkHubDaemon(config, secrets);

  const checks: DoctorCheck[] = [
    nodeCheck,
    sqliteCheck,
    dataDirCheck,
    tokenCheck,
    passwordCheck,
    receiversCheck,
    hubCheck,
  ];
  const ok = checks.every((c) => c.status !== "fail");

  if (globals.json) {
    printJson({ ok, checks });
  } else {
    for (const check of checks) {
      writeStdout(
        `${formatStatusBadge(check.status)} ${check.name}: ${check.detail}`
      );
    }
  }

  return ok ? CLI_EXIT_OK : CLI_EXIT_ERROR;
};
