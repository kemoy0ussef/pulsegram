import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { isLocalUrl } from "../core/config.js";
import { createHubUnavailableError } from "../core/errors.js";
import type { ResolvedPulsegramConfig } from "../core/types.js";
import { abortableSleep } from "../telegram/retry.js";

const LOCK_FILENAME = "daemon.lock";
const PID_FILENAME = "daemon.pid";
const DEFAULT_LOCK_STALE_MS = 15_000;

export const LOCAL_HUB_HEALTH_TIMEOUT_MS = 800;
export const REMOTE_HUB_HEALTH_TIMEOUT_MS = 5000;

export const getHubHealthTimeoutMs = (hubUrl: string): number =>
  isLocalUrl(hubUrl)
    ? LOCAL_HUB_HEALTH_TIMEOUT_MS
    : REMOTE_HUB_HEALTH_TIMEOUT_MS;

export interface DaemonLockInfo {
  readonly pid: number;
  readonly startedAt: number;
  readonly host: string;
  readonly port: number;
}

export interface HubHealthResponse {
  readonly ok: boolean;
  readonly version: string;
  readonly uptimeMs: number;
  readonly pid: number;
}

export type HubHealthFailureReason =
  | "timeout"
  | "http_status"
  | "invalid_body"
  | "network_error";

export type HubHealthProbeResult =
  | {
      readonly ok: true;
      readonly health: HubHealthResponse;
    }
  | {
      readonly ok: false;
      readonly reason: HubHealthFailureReason;
      readonly detail: string;
      readonly status?: number | undefined;
      readonly cause?: unknown;
    };

export interface DaemonStatusInfo {
  readonly running: boolean;
  readonly pid: number | null;
  readonly hubUrl: string;
  readonly health: HubHealthResponse | null;
}

export const getDaemonLockPath = (dataDir: string): string =>
  path.join(dataDir, LOCK_FILENAME);

export const getDaemonPidPath = (dataDir: string): string =>
  path.join(dataDir, PID_FILENAME);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
};

const isTimeoutLikeError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "TimeoutError" || error.name === "AbortError");

export const probeHubHealthWithReason = async (
  hubUrl: string,
  timeoutMs: number = getHubHealthTimeoutMs(hubUrl)
): Promise<HubHealthProbeResult> => {
  let response: Response;
  try {
    response = await fetch(`${hubUrl.replace(/\/+$/u, "")}/v1/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutLikeError(error)) {
      return {
        ok: false,
        reason: "timeout",
        detail: `Health check timed out after ${String(timeoutMs)}ms`,
        cause: error,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: "network_error",
      detail: `Network error: ${message}`,
      cause: error,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: "http_status",
      status: response.status,
      detail: `Health check returned HTTP ${String(response.status)}`,
    };
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    return {
      ok: false,
      reason: "invalid_body",
      detail: "Health check returned invalid JSON",
      cause: error,
    };
  }

  if (
    isRecord(raw) &&
    raw.ok === true &&
    typeof raw.version === "string" &&
    typeof raw.uptimeMs === "number" &&
    typeof raw.pid === "number"
  ) {
    return {
      ok: true,
      health: {
        ok: true,
        version: raw.version,
        uptimeMs: raw.uptimeMs,
        pid: raw.pid,
      },
    };
  }

  return {
    ok: false,
    reason: "invalid_body",
    detail: "Health check response did not match expected schema",
  };
};

export const probeHubHealth = async (
  hubUrl: string,
  timeoutMs?: number
): Promise<HubHealthResponse | null> => {
  const result = await probeHubHealthWithReason(hubUrl, timeoutMs);
  return result.ok ? result.health : null;
};

export const readDaemonLock = (dataDir: string): DaemonLockInfo | null => {
  const lockPath = getDaemonLockPath(dataDir);
  if (!existsSync(lockPath)) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(lockPath, "utf-8"));
    if (
      isRecord(raw) &&
      typeof raw.pid === "number" &&
      typeof raw.startedAt === "number" &&
      typeof raw.host === "string" &&
      typeof raw.port === "number"
    ) {
      return {
        pid: raw.pid,
        startedAt: raw.startedAt,
        host: raw.host,
        port: raw.port,
      };
    }
    return null;
  } catch {
    return null;
  }
};

export const writeDaemonPid = (dataDir: string, pid: number): void => {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(getDaemonPidPath(dataDir), `${String(pid)}\n`, "utf-8");
};

export const readDaemonPid = (dataDir: string): number | null => {
  const pidPath = getDaemonPidPath(dataDir);
  if (!existsSync(pidPath)) {
    return null;
  }
  const parsed = Number(readFileSync(pidPath, "utf-8").trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

export const removeDaemonPid = (dataDir: string): void => {
  const pidPath = getDaemonPidPath(dataDir);
  if (existsSync(pidPath)) {
    try {
      unlinkSync(pidPath);
    } catch {
      // Ignore concurrent deletion
    }
  }
};

export const releaseDaemonLock = (dataDir: string, ownerPid?: number): void => {
  const lockPath = getDaemonLockPath(dataDir);
  if (!existsSync(lockPath)) {
    return;
  }
  if (ownerPid !== undefined) {
    const current = readDaemonLock(dataDir);
    if (current !== null && current.pid !== ownerPid) {
      return;
    }
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // Ignore concurrent deletion
  }
};

const tryCreateLockExclusive = (
  lockPath: string,
  info: DaemonLockInfo
): boolean => {
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(info)}\n`, undefined, "utf-8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      return false;
    }
    throw error;
  }
};

/**
 * Atomically acquires the daemon startup lock. If an existing lock belongs to a
 * dead process or has expired and /v1/health is unreachable, reclaims it safely.
 */
export const acquireDaemonLock = async (
  dataDir: string,
  hubUrl: string,
  info: DaemonLockInfo,
  staleMs: number = DEFAULT_LOCK_STALE_MS
): Promise<boolean> => {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = getDaemonLockPath(dataDir);

  if (tryCreateLockExclusive(lockPath, info)) {
    return true;
  }

  const existing = readDaemonLock(dataDir);
  const health = await probeHubHealth(hubUrl, getHubHealthTimeoutMs(hubUrl));
  if (health !== null) {
    return false;
  }

  const isStale =
    existing === null ||
    !isProcessAlive(existing.pid) ||
    Date.now() - existing.startedAt > staleMs;

  if (!isStale) {
    return false;
  }

  if (existing === null) {
    releaseDaemonLock(dataDir);
  } else {
    releaseDaemonLock(dataDir, existing.pid);
  }
  return tryCreateLockExclusive(lockPath, info);
};

export const getDaemonStatus = async (
  config: Pick<ResolvedPulsegramConfig, "dataDir" | "hubUrl">
): Promise<DaemonStatusInfo> => {
  const health = await probeHubHealth(config.hubUrl);
  if (health !== null) {
    return {
      running: true,
      pid: health.pid,
      hubUrl: config.hubUrl,
      health,
    };
  }

  return {
    running: false,
    pid: readDaemonPid(config.dataDir),
    hubUrl: config.hubUrl,
    health: null,
  };
};

const waitForHubReady = async (
  hubUrl: string,
  timeoutMs: number
): Promise<HubHealthResponse | null> => {
  const deadline = Date.now() + timeoutMs;

  const checkLoop = async (
    delayMs: number
  ): Promise<HubHealthResponse | null> => {
    const health = await probeHubHealth(hubUrl, getHubHealthTimeoutMs(hubUrl));
    if (health !== null) {
      return health;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await abortableSleep(
      Math.min(delayMs, Math.max(25, deadline - Date.now()))
    );
    return await checkLoop(Math.min(250, delayMs + 50));
  };

  return await checkLoop(50);
};

export interface EnsureDaemonOptions {
  readonly cliEntryPath: string;
  readonly startupTimeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly extensionPath?: string | undefined;
}

/**
 * Ensures the local Hub Daemon is running, spawning it detached with lockfile
 * coordination if unreachable. Never spawns for remote hub URLs.
 */
export const ensureDaemonRunning = async (
  config: ResolvedPulsegramConfig,
  options: EnsureDaemonOptions
): Promise<HubHealthResponse> => {
  const existingProbe = await probeHubHealthWithReason(
    config.hubUrl,
    getHubHealthTimeoutMs(config.hubUrl)
  );
  if (existingProbe.ok) {
    return existingProbe.health;
  }

  if (!config.isLocalHub) {
    throw createHubUnavailableError(
      `Remote pulsegram hub at ${config.hubUrl} is unreachable (${existingProbe.detail}).`,
      existingProbe.cause === undefined
        ? undefined
        : { cause: existingProbe.cause }
    );
  }

  const startupTimeoutMs = options.startupTimeoutMs ?? 5000;
  const acquired = await acquireDaemonLock(config.dataDir, config.hubUrl, {
    pid: process.pid,
    startedAt: Date.now(),
    host: config.hubHost,
    port: config.hubPort,
  });

  if (acquired) {
    try {
      const forwardedEnv: Record<string, string | undefined> = {
        ...process.env,
        PULSEGRAM_DATA_DIR: config.dataDir,
        PULSEGRAM_HUB_HOST: config.hubHost,
        PULSEGRAM_HUB_PORT: String(config.hubPort),
      };
      if (config.botToken.length > 0) {
        forwardedEnv.PULSEGRAM_BOT_TOKEN = config.botToken;
      }
      if (
        config.registrationPassword !== undefined &&
        config.registrationPassword.length > 0
      ) {
        forwardedEnv.PULSEGRAM_REGISTER_PASSWORD = config.registrationPassword;
      }
      if (config.apiBaseUrl.length > 0) {
        forwardedEnv.PULSEGRAM_API_BASE_URL = config.apiBaseUrl;
      }
      if (config.hubSecret !== undefined && config.hubSecret.length > 0) {
        forwardedEnv.PULSEGRAM_HUB_SECRET = config.hubSecret;
      }
      if (config.adminUserId !== undefined) {
        forwardedEnv.PULSEGRAM_ADMIN_USER_ID = String(config.adminUserId);
      }
      const spawnArgs = [
        options.cliEntryPath,
        "daemon",
        "start",
        "--foreground",
      ];
      if (
        options.extensionPath !== undefined &&
        options.extensionPath.trim().length > 0
      ) {
        const resolvedExtensionPath = path.resolve(
          options.extensionPath.trim()
        );
        spawnArgs.push("--extension", resolvedExtensionPath);
        forwardedEnv.PULSEGRAM_BOT_EXTENSION = resolvedExtensionPath;
      }
      const child = spawn(process.execPath, spawnArgs, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...forwardedEnv,
          ...options.env,
        },
      });
      child.unref();
    } catch (error) {
      releaseDaemonLock(config.dataDir, process.pid);
      throw createHubUnavailableError("Failed to spawn pulsegram hub daemon", {
        cause: error,
      });
    }
  }

  const ready = await waitForHubReady(config.hubUrl, startupTimeoutMs);
  if (acquired) {
    releaseDaemonLock(config.dataDir, process.pid);
  }

  if (ready === null) {
    throw createHubUnavailableError(
      `Timed out waiting for pulsegram hub daemon at ${config.hubUrl}`
    );
  }

  return ready;
};

/**
 * Stops a running Hub Daemon gracefully via /v1/admin/shutdown, falling back
 * to verified PID termination if needed.
 */
export const stopDaemon = async (
  config: Pick<ResolvedPulsegramConfig, "dataDir" | "hubUrl" | "hubSecret">,
  timeoutMs = 5000
): Promise<boolean> => {
  const local = isLocalUrl(config.hubUrl);
  const probeTimeoutMs = getHubHealthTimeoutMs(config.hubUrl);
  const health = await probeHubHealth(config.hubUrl, probeTimeoutMs);
  if (health === null) {
    if (local) {
      removeDaemonPid(config.dataDir);
      releaseDaemonLock(config.dataDir);
    }
    return false;
  }

  const headers: Record<string, string> = {};
  if (config.hubSecret !== undefined && config.hubSecret.length > 0) {
    headers.authorization = `Bearer ${config.hubSecret}`;
  }

  try {
    await fetch(`${config.hubUrl.replace(/\/+$/u, "")}/v1/admin/shutdown`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Fall through to health check & local-only verified PID fallback
  }

  const deadline = Date.now() + timeoutMs;
  let stoppedGracefully = false;
  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- intentional sequential shutdown poll
    const check = await probeHubHealth(config.hubUrl, probeTimeoutMs);
    if (check === null) {
      stoppedGracefully = true;
      break;
    }
    if (Date.now() >= deadline) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- intentional sequential shutdown poll backoff
    await abortableSleep(100);
  }

  if (!local) {
    return stoppedGracefully;
  }

  if (!stoppedGracefully && isProcessAlive(health.pid)) {
    try {
      process.kill(health.pid, "SIGTERM");
    } catch {
      // Ignore if already exited
    }
    const termDeadline = Date.now() + 2000;
    while (isProcessAlive(health.pid) && Date.now() < termDeadline) {
      // oxlint-disable-next-line no-await-in-loop -- intentional sequential SIGTERM exit wait
      await abortableSleep(50);
    }
  }

  removeDaemonPid(config.dataDir);
  releaseDaemonLock(config.dataDir);
  return true;
};
