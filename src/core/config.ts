import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { createConfigError } from "./errors.js";
import type {
  ResolvedPulsegramConfig,
  PulsegramConfigInput,
  PulsegramFileConfig,
} from "./types.js";

export const DEFAULT_HUB_HOST = "127.0.0.1";
export const DEFAULT_HUB_PORT = 47_821;
export const DEFAULT_API_BASE_URL = "https://api.telegram.org";

const CONFIG_FILENAME = "config.json";
const SECRET_FILENAME = "hub.secret";
const NEWLINE_REGEX = /\r?\n/u;
const TRAILING_SLASHES_REGEX = /\/+$/u;
const POSITIVE_INT_REGEX = /^\d+$/u;

const FileConfigSchema = z.object({
  botToken: z.string().min(1).optional(),
  registrationPasswordHash: z.string().min(1).optional(),
  adminUserId: z.number().int().positive().optional(),
  hubHost: z.string().min(1).optional(),
  hubPort: z.number().int().min(1).max(65_535).optional(),
  hubUrl: z.url().optional(),
  hubSecret: z.string().min(1).optional(),
  apiBaseUrl: z.url().optional(),
});

const trimOrUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

const firstDefinedString = (
  ...values: readonly (string | undefined)[]
): string | undefined => {
  for (const val of values) {
    const trimmed = trimOrUndefined(val);
    if (trimmed !== undefined) {
      return trimmed;
    }
  }
  return undefined;
};

/**
 * Resolves the cross-platform default data directory for pulsegram.
 */
export const resolveDefaultDataDir = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform
): string => {
  const fromEnv = trimOrUndefined(env.PULSEGRAM_DATA_DIR);
  if (fromEnv !== undefined) {
    return path.resolve(fromEnv);
  }

  if (platform === "win32") {
    const localAppData = trimOrUndefined(env.LOCALAPPDATA);
    if (localAppData !== undefined) {
      return path.join(localAppData, "pulsegram");
    }
    return path.join(homedir(), "AppData", "Local", "pulsegram");
  }

  const xdgDataHome = trimOrUndefined(env.XDG_DATA_HOME);
  if (xdgDataHome !== undefined) {
    return path.join(xdgDataHome, "pulsegram");
  }
  return path.join(homedir(), ".local", "share", "pulsegram");
};

/**
 * Parses a minimal .env file into a key-value map without mutating process.env.
 */
export const parseDotEnv = (content: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(NEWLINE_REGEX)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
};

const loadDotEnvIfPresent = (cwd: string): Record<string, string> => {
  const dotEnvPath = path.join(cwd, ".env");
  if (!existsSync(dotEnvPath)) {
    return {};
  }
  try {
    return parseDotEnv(readFileSync(dotEnvPath, "utf-8"));
  } catch {
    return {};
  }
};

export const getConfigFilePath = (dataDir: string): string =>
  path.join(dataDir, CONFIG_FILENAME);

export const getHubSecretPath = (dataDir: string): string =>
  path.join(dataDir, SECRET_FILENAME);

export const loadConfigFile = (dataDir: string): PulsegramFileConfig => {
  const configPath = getConfigFilePath(dataDir);
  if (!existsSync(configPath)) {
    return {};
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (error) {
    throw createConfigError(`Failed to parse config file at ${configPath}`, {
      cause: error,
    });
  }

  const parsed = FileConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw createConfigError(
      `Invalid config file at ${configPath}: ${parsed.error.message}`
    );
  }

  return parsed.data;
};

export const saveConfigFile = (
  dataDir: string,
  config: PulsegramFileConfig
): string => {
  const parsed = FileConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw createConfigError(`Invalid config values: ${parsed.error.message}`);
  }

  mkdirSync(dataDir, { recursive: true });
  const configPath = getConfigFilePath(dataDir);
  writeFileSync(configPath, `${JSON.stringify(parsed.data, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });

  if (process.platform !== "win32") {
    chmodSync(configPath, 0o600);
  }

  return configPath;
};

/**
 * Reads an existing hub secret from disk, or generates a new 32-byte hex secret
 * with 0o600 permissions on POSIX systems.
 */
export const ensureHubSecret = (dataDir: string): string => {
  const secretPath = getHubSecretPath(dataDir);
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, "utf-8").trim();
    if (existing.length >= 16) {
      return existing;
    }
  }

  mkdirSync(dataDir, { recursive: true });
  const generated = randomBytes(32).toString("hex");
  try {
    const fd = openSync(secretPath, "wx", 0o600);
    try {
      writeSync(fd, `${generated}\n`, undefined, "utf-8");
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") {
      chmodSync(secretPath, 0o600);
    }
    return generated;
  } catch (error) {
    const isExists =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EEXIST";
    if (!isExists) {
      throw error;
    }
    const existing = readFileSync(secretPath, "utf-8").trim();
    if (existing.length >= 16) {
      return existing;
    }
    writeFileSync(secretPath, `${generated}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    if (process.platform !== "win32") {
      chmodSync(secretPath, 0o600);
    }
    return generated;
  }
};

export const readHubSecretIfExists = (dataDir: string): string | undefined => {
  const secretPath = getHubSecretPath(dataDir);
  if (!existsSync(secretPath)) {
    return undefined;
  }
  const existing = readFileSync(secretPath, "utf-8").trim();
  return existing.length >= 16 ? existing : undefined;
};

const parsePositiveInt = (
  value: number | string | undefined,
  fieldName: string
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!POSITIVE_INT_REGEX.test(trimmed)) {
      throw createConfigError(
        `${fieldName} must be a positive integer, received "${value}"`
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw createConfigError(
        `${fieldName} must be a positive integer, received "${value}"`
      );
    }
    return parsed;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw createConfigError(
      `${fieldName} must be a positive integer, received "${String(value)}"`
    );
  }
  return value;
};

const parsePort = (
  value: number | string | undefined,
  fieldName: string
): number | undefined => {
  const num = parsePositiveInt(value, fieldName);
  if (num !== undefined && num > 65_535) {
    throw createConfigError(
      `${fieldName} must be between 1 and 65535, received ${String(num)}`
    );
  }
  return num;
};

export const formatHostForUrl = (host: string): string => {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
};

export const isLocalHost = (host: string): boolean => {
  const normalized = host
    .trim()
    .replaceAll(/^\[|\]$/gu, "")
    .toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  );
};

export const isLocalUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    return isLocalHost(parsed.hostname);
  } catch {
    return false;
  }
};

const assertRequiredAuth = (botToken: string): void => {
  if (botToken.length === 0) {
    throw createConfigError(
      "Missing Telegram bot token. Set PULSEGRAM_BOT_TOKEN, pass botToken, or run `pulsegram init`."
    );
  }
};

const resolveHubSettings = (
  input: PulsegramConfigInput,
  mergedEnv: Readonly<Record<string, string | undefined>>,
  fileConfig: PulsegramFileConfig,
  dataDir: string
) => {
  const hubHost =
    firstDefinedString(
      input.hubHost,
      mergedEnv.PULSEGRAM_HUB_HOST,
      fileConfig.hubHost
    ) ?? DEFAULT_HUB_HOST;

  const hubPort =
    parsePort(input.hubPort, "hubPort") ??
    parsePort(mergedEnv.PULSEGRAM_HUB_PORT, "PULSEGRAM_HUB_PORT") ??
    fileConfig.hubPort ??
    DEFAULT_HUB_PORT;

  const explicitHubUrl = firstDefinedString(
    input.hubUrl,
    mergedEnv.PULSEGRAM_HUB_URL,
    fileConfig.hubUrl
  );

  const hubUrl = (
    explicitHubUrl ?? `http://${formatHostForUrl(hubHost)}:${String(hubPort)}`
  ).replace(TRAILING_SLASHES_REGEX, "");

  const hubSecret =
    firstDefinedString(
      input.hubSecret,
      mergedEnv.PULSEGRAM_HUB_SECRET,
      fileConfig.hubSecret
    ) ?? readHubSecretIfExists(dataDir);

  return {
    hubHost,
    hubPort,
    hubUrl,
    hubSecret,
    isLocalHub: isLocalUrl(hubUrl),
  };
};

/**
 * Resolves pulsegram configuration with precedence:
 *   explicit input > environment variables > .env file (optional) > <dataDir>/config.json > defaults
 */
export const resolveConfig = (
  input: PulsegramConfigInput = {},
  options?: {
    readonly requireAuth?: boolean | undefined;
    readonly cwd?: string | undefined;
  }
): ResolvedPulsegramConfig => {
  const requireAuth = options?.requireAuth ?? true;
  const baseEnv = input.env ?? process.env;
  const dotEnv =
    input.loadDotEnv === true
      ? loadDotEnvIfPresent(options?.cwd ?? process.cwd())
      : {};

  const mergedEnv: Record<string, string | undefined> = {
    ...dotEnv,
    ...baseEnv,
  };

  const explicitDataDir = trimOrUndefined(input.dataDir);
  const dataDir =
    explicitDataDir === undefined
      ? resolveDefaultDataDir(mergedEnv)
      : path.resolve(explicitDataDir);

  const fileConfig = loadConfigFile(dataDir);

  const botToken =
    firstDefinedString(
      input.botToken,
      mergedEnv.PULSEGRAM_BOT_TOKEN,
      fileConfig.botToken
    ) ?? "";

  const registrationPassword = firstDefinedString(
    input.registrationPassword,
    mergedEnv.PULSEGRAM_REGISTER_PASSWORD
  );

  const registrationPasswordHash = firstDefinedString(
    input.registrationPasswordHash,
    fileConfig.registrationPasswordHash
  );

  const adminUserId =
    parsePositiveInt(input.adminUserId, "adminUserId") ??
    parsePositiveInt(
      trimOrUndefined(mergedEnv.PULSEGRAM_ADMIN_USER_ID),
      "PULSEGRAM_ADMIN_USER_ID"
    ) ??
    fileConfig.adminUserId;

  if (requireAuth) {
    assertRequiredAuth(botToken);
  }

  const hub = resolveHubSettings(input, mergedEnv, fileConfig, dataDir);

  const apiBaseUrl = (
    firstDefinedString(
      input.apiBaseUrl,
      mergedEnv.PULSEGRAM_API_BASE_URL,
      fileConfig.apiBaseUrl
    ) ?? DEFAULT_API_BASE_URL
  ).replace(TRAILING_SLASHES_REGEX, "");

  return {
    botToken,
    registrationPassword,
    registrationPasswordHash,
    adminUserId,
    ...hub,
    dataDir,
    apiBaseUrl,
  };
};
