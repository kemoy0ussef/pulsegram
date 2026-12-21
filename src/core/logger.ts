export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

// Matches Telegram bot tokens in URLs or standalone strings (e.g. 123456789:ABCdef_...)
const TELEGRAM_TOKEN_PATTERN = /\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/gu;
const TELEGRAM_BOT_URL_PATTERN = /\/bot\d{6,12}:[A-Za-z0-9_-]{20,}/gu;
const BEARER_HEADER_PATTERN = /(?<prefix>Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu;

/**
 * Redacts Telegram bot tokens, Bearer tokens, and any explicitly provided secret strings.
 */
export const redactSecrets = (
  input: string,
  secrets: readonly (string | undefined)[] = []
): string => {
  let output = input
    .replaceAll(TELEGRAM_BOT_URL_PATTERN, "/bot[REDACTED]")
    .replaceAll(TELEGRAM_TOKEN_PATTERN, "[REDACTED_TOKEN]")
    .replaceAll(BEARER_HEADER_PATTERN, "$<prefix>[REDACTED]");

  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      output = output.replaceAll(secret, "[REDACTED]");
    }
  }

  return output;
};

export interface Logger {
  readonly debug: (message: string, meta?: Record<string, unknown>) => void;
  readonly info: (message: string, meta?: Record<string, unknown>) => void;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
  readonly error: (message: string, meta?: Record<string, unknown>) => void;
  readonly addSecret: (secret: string | undefined) => void;
}

export interface LoggerOptions {
  readonly level?: LogLevel | undefined;
  readonly secrets?: readonly (string | undefined)[] | undefined;
  readonly write?: ((line: string) => void) | undefined;
  readonly scope?: string | undefined;
}

/**
 * Creates a secret-redacting logger that writes strictly to stderr (safe for MCP stdout).
 */
export const createLogger = (options?: LoggerOptions): Logger => {
  const minPriority = LEVEL_PRIORITY[options?.level ?? "info"];
  const writeLine =
    options?.write ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });
  const scope = options?.scope ?? "pulsegram";
  const secrets: string[] = [];

  for (const secret of options?.secrets ?? []) {
    if (secret !== undefined && secret.length >= 4) {
      secrets.push(secret);
    }
  }

  const emit = (
    level: Exclude<LogLevel, "silent">,
    message: string,
    meta?: Record<string, unknown>
  ): void => {
    if (LEVEL_PRIORITY[level] < minPriority) {
      return;
    }

    const timestamp = new Date().toISOString();
    const metaSuffix =
      meta === undefined || Object.keys(meta).length === 0
        ? ""
        : ` ${JSON.stringify(meta)}`;
    const raw = `[${timestamp}] [${scope}] [${level.toUpperCase()}] ${message}${metaSuffix}`;
    writeLine(redactSecrets(raw, secrets));
  };

  return {
    debug(message, meta) {
      emit("debug", message, meta);
    },
    info(message, meta) {
      emit("info", message, meta);
    },
    warn(message, meta) {
      emit("warn", message, meta);
    },
    error(message, meta) {
      emit("error", message, meta);
    },
    addSecret(secret) {
      if (
        secret !== undefined &&
        secret.length >= 4 &&
        !secrets.includes(secret)
      ) {
        secrets.push(secret);
      }
    },
  };
};
