import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { defineBot } from "../../src/bot/builder.js";
import type { GlobalCliFlags } from "../../src/cli/args.js";
import { runDaemonCommand } from "../../src/cli/commands.js";
import { runDoctorCommand } from "../../src/cli/doctor.js";
import {
  ensureHubSecret,
  getHubSecretPath,
  resolveConfig,
  saveConfigFile,
} from "../../src/core/config.js";
import { PulsegramError } from "../../src/core/errors.js";
import { createLogger } from "../../src/core/logger.js";
import { openPulsegramDatabase } from "../../src/db/database.js";
import { createRepositories } from "../../src/db/repositories.js";
import {
  acquireDaemonLock,
  ensureDaemonRunning,
  getDaemonLockPath,
  readDaemonLock,
} from "../../src/hub/lifecycle.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import type { TelegramUpdate } from "../../src/telegram/types.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";

const tempDirs: string[] = [];
const activeDaemons: HubDaemon[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pulsegram-phase3-"));
  tempDirs.push(dir);
  return dir;
};

const makeGlobals = (overrides: Partial<GlobalCliFlags>): GlobalCliFlags => ({
  json: true,
  help: false,
  version: false,
  noSpawn: false,
  noFallback: false,
  ...overrides,
});

const getFreePort = async (): Promise<number> => {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  srv.close();
  await once(srv, "close");
  return port;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const makeTextUpdate = (
  updateId: number,
  userId: number,
  text: string
): TelegramUpdate => ({
  update_id: updateId,
  message: {
    message_id: 1000 + updateId,
    date: Math.floor(Date.now() / 1000),
    chat: { id: userId, type: "private" },
    from: {
      id: userId,
      is_bot: false,
      first_name: "User",
      username: "user1",
    },
    text,
  },
});

const waitFor = async (
  predicate: () => boolean,
  timeoutMs = 3000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- polling test condition until deadline
    await delay(20);
  }
  throw new Error("Timed out waiting for condition");
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const daemon of activeDaemons.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- sequential daemon teardown in test cleanup
    await daemon.close();
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows
    }
  }
});

describe("Phase 3 hardening regressions", () => {
  it("does not execute --extension in parent CLI on detached daemon start, rejects missing extension path, and forwards --foreground on restart", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      const markerFile = path.join(dataDir, "extension-executed.marker");
      const extFile = path.join(dataDir, "side-effect-ext.mjs");
      writeFileSync(
        extFile,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerFile)}, "ran");\nexport default {};\n`,
        "utf-8"
      );

      const runningDaemon = await startHubDaemon({
        config: resolveConfig(
          {
            botToken: mockTg.botToken,
            dataDir,
            hubHost: "127.0.0.1",
            hubSecret: "phase3-daemon-secret",
            apiBaseUrl: mockTg.baseUrl,
          },
          { requireAuth: true }
        ),
        listenPort: 0,
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
      });
      activeDaemons.push(runningDaemon);

      saveConfigFile(dataDir, {
        botToken: mockTg.botToken,
        apiBaseUrl: mockTg.baseUrl,
        hubSecret: runningDaemon.hubSecret,
        hubPort: runningDaemon.port,
      });

      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);

      // Detached daemon start with an already-running hub validates path without importing it
      const code = await runDaemonCommand(
        ["start", "--extension", extFile],
        makeGlobals({
          dataDir,
          hubUrl: runningDaemon.hubUrl,
          hubPort: runningDaemon.port,
        })
      );
      expect(code).toBe(0);
      expect(existsSync(markerFile)).toBe(false);

      // Non-existent extension path fails fast with CONFIG_ERROR
      await expect(
        runDaemonCommand(
          ["start", "--extension", path.join(dataDir, "missing-ext.mjs")],
          makeGlobals({
            dataDir,
            hubUrl: runningDaemon.hubUrl,
            hubPort: runningDaemon.port,
          })
        )
      ).rejects.toThrow(PulsegramError);

      // Restart with --foreground invokes foreground path (verified by importing invalidExtFile)
      const invalidExtFile = path.join(dataDir, "invalid-fg-ext.mjs");
      writeFileSync(
        invalidExtFile,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerFile)}, "fg-ran");\nexport default "not-an-extension";\n`,
        "utf-8"
      );
      await expect(
        runDaemonCommand(
          ["restart", "--foreground", "--extension", invalidExtFile],
          makeGlobals({
            dataDir,
            hubPort: runningDaemon.port,
          })
        )
      ).rejects.toThrow(PulsegramError);
      expect(existsSync(markerFile)).toBe(true);

      stdoutSpy.mockRestore();
    } finally {
      await mockTg.close();
    }
  });

  it("lets access:'unregistered' custom commands fall through for registered users instead of swallowing /start or built-ins", async () => {
    const mockTg = await createMockTelegramServer();
    try {
      const dataDir = makeTempDir();
      let unregStartRan = 0;
      let unregMuteRan = 0;

      const bot = defineBot()
        .command({
          name: "start",
          access: "unregistered",
          handler: async (ctx) => {
            unregStartRan += 1;
            await ctx.reply("Guest start");
          },
        })
        .command({
          name: "mute",
          access: "unregistered",
          handler: async (ctx) => {
            unregMuteRan += 1;
            await ctx.reply("Guest mute");
          },
        });

      const daemon = await startHubDaemon({
        config: resolveConfig(
          {
            botToken: mockTg.botToken,
            dataDir,
            hubHost: "127.0.0.1",
            hubSecret: "phase3-router-secret",
            apiBaseUrl: mockTg.baseUrl,
          },
          { requireAuth: true }
        ),
        listenPort: 0,
        logger: createLogger({ level: "silent" }),
        pollTimeoutSeconds: 1,
        extension: bot,
      });
      activeDaemons.push(daemon);

      daemon.repos.upsertReceiver({
        userId: 5001,
        username: "user1",
        firstName: "User",
      });

      mockTg.pushUpdate(makeTextUpdate(1, 5001, "/start"));
      await waitFor(() =>
        mockTg.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            c.body?.chat_id === 5001 &&
            c.body?.text !== "Guest start"
        )
      );
      expect(unregStartRan).toBe(0);

      mockTg.pushUpdate(makeTextUpdate(2, 5001, "/mute 15m"));
      await waitFor(() => {
        const rec = daemon.repos.getReceiverById(5001);
        return rec !== null && rec.mutedUntil !== null;
      });
      expect(unregMuteRan).toBe(0);
    } finally {
      await mockTg.close();
    }
  });

  it("preserves existing hub.secret atomically, guards stale daemon.lock reclamation by PID, and forwards PULSEGRAM_ADMIN_USER_ID", async () => {
    const dataDir = makeTempDir();
    const secretPath = getHubSecretPath(dataDir);
    const presetSecret = "a".repeat(64);
    writeFileSync(secretPath, `${presetSecret}\n`, "utf-8");
    expect(ensureHubSecret(dataDir)).toBe(presetSecret);

    // Creation in a fresh directory always agrees on a single valid secret
    const freshDir = makeTempDir();
    const first = ensureHubSecret(freshDir);
    const second = ensureHubSecret(freshDir);
    expect(first.length).toBe(64);
    expect(second).toBe(first);

    // acquireDaemonLock does not unlink a lock whose owner PID changed concurrently
    const lockDir = makeTempDir();
    const lockPath = getDaemonLockPath(lockDir);
    const liveLock = {
      pid: process.pid,
      startedAt: Date.now(),
      host: "127.0.0.1",
      port: 49_999,
    };
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_991,
        startedAt: Date.now() - 60_000,
        host: "127.0.0.1",
        port: 49_999,
      }),
      "utf-8"
    );

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        writeFileSync(lockPath, JSON.stringify(liveLock), "utf-8");
        await Promise.resolve();
        throw new Error("ECONNREFUSED");
      });

    const acquired = await acquireDaemonLock(
      lockDir,
      "http://127.0.0.1:49999",
      {
        pid: 123_456,
        startedAt: Date.now(),
        host: "127.0.0.1",
        port: 49_999,
      }
    );
    fetchSpy.mockRestore();

    expect(acquired).toBe(false);
    expect(readDaemonLock(lockDir)?.pid).toBe(process.pid);

    // ensureDaemonRunning forwards PULSEGRAM_ADMIN_USER_ID to the spawned child
    const spawnDir = makeTempDir();
    const capturedEnvPath = path.join(spawnDir, "captured-env.json");
    const fakeCli = path.join(spawnDir, "fake-cli.mjs");
    writeFileSync(
      fakeCli,
      `import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(capturedEnvPath)}, JSON.stringify({ admin: process.env.PULSEGRAM_ADMIN_USER_ID ?? null }));
const port = Number(process.env.PULSEGRAM_HUB_PORT);
const srv = createServer((req, res) => {
  if (req.url === "/v1/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: "0.0.0-test", uptimeMs: 1, pid: process.pid }));
    setTimeout(() => srv.close(() => process.exit(0)), 150);
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
`,
      "utf-8"
    );

    const freePort = await getFreePort();
    const spawnConfig = resolveConfig(
      {
        botToken: "123456:TESTTOKEN",
        dataDir: spawnDir,
        hubHost: "127.0.0.1",
        hubPort: freePort,
        adminUserId: 777_888,
      },
      { requireAuth: false }
    );

    const health = await ensureDaemonRunning(spawnConfig, {
      cliEntryPath: fakeCli,
      startupTimeoutMs: 4000,
    });
    expect(health.ok).toBe(true);
    const capturedRaw: unknown = JSON.parse(
      readFileSync(capturedEnvPath, "utf-8")
    );
    expect(isRecord(capturedRaw) ? capturedRaw.admin : null).toBe("777888");
  });

  it("round-trips attachment type 'other' and closes database cleanly with checkpointOnClose: false", () => {
    const dataDir = makeTempDir();
    const db = openPulsegramDatabase(dataDir, { checkpointOnClose: false });
    try {
      const repos = createRepositories(db);
      const inserted = repos.insertMessage({
        direction: "inbound",
        chatId: 9001,
        telegramMessageId: 42,
        text: null,
        attachments: [
          {
            fileId: "sticker-file-1",
            type: "other",
            fileName: "sticker.webp",
          },
        ],
      });
      const fetched = repos
        .listMessages({ chatId: 9001, limit: 10 })
        .find((m) => m.id === inserted.id);
      expect(fetched?.attachments).toEqual([
        {
          fileId: "sticker-file-1",
          type: "other",
          fileName: "sticker.webp",
          mimeType: undefined,
          size: undefined,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("reports registration_password as warn (exit 0) in doctor when PULSEGRAM_BOT_EXTENSION is set without executing it", async () => {
    const mockTg = await createMockTelegramServer();
    const prevExt = process.env.PULSEGRAM_BOT_EXTENSION;
    const prevPwd = process.env.PULSEGRAM_REGISTER_PASSWORD;
    try {
      const dataDir = makeTempDir();
      const markerFile = path.join(dataDir, "doctor-should-not-run.marker");
      const extFile = path.join(dataDir, "doctor-ext.mjs");
      writeFileSync(
        extFile,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerFile)}, "ran");\nexport default {};\n`,
        "utf-8"
      );

      saveConfigFile(dataDir, {
        botToken: mockTg.botToken,
        apiBaseUrl: mockTg.baseUrl,
        hubPort: 49_998,
      });

      process.env.PULSEGRAM_BOT_EXTENSION = extFile;
      delete process.env.PULSEGRAM_REGISTER_PASSWORD;

      let output = "";
      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation((chunk) => {
          output += String(chunk);
          return true;
        });

      const exitCode = await runDoctorCommand([], makeGlobals({ dataDir }));

      stdoutSpy.mockRestore();

      expect(exitCode).toBe(0);
      expect(existsSync(markerFile)).toBe(false);

      const parsedRaw: unknown = JSON.parse(output);
      expect(isRecord(parsedRaw)).toBe(true);
      if (isRecord(parsedRaw)) {
        expect(parsedRaw.ok).toBe(true);
        const checks: readonly unknown[] = Array.isArray(parsedRaw.checks)
          ? parsedRaw.checks
          : [];
        const pwdCheck: unknown = checks.find(
          (c) => isRecord(c) && c.name === "registration_password"
        );
        expect(isRecord(pwdCheck)).toBe(true);
        if (isRecord(pwdCheck)) {
          expect(pwdCheck.status).toBe("warn");
          expect(String(pwdCheck.detail)).toContain("PULSEGRAM_BOT_EXTENSION");
        }
      }
    } finally {
      if (prevExt === undefined) {
        delete process.env.PULSEGRAM_BOT_EXTENSION;
      } else {
        process.env.PULSEGRAM_BOT_EXTENSION = prevExt;
      }
      if (prevPwd === undefined) {
        delete process.env.PULSEGRAM_REGISTER_PASSWORD;
      } else {
        process.env.PULSEGRAM_REGISTER_PASSWORD = prevPwd;
      }
      await mockTg.close();
    }
  });
});
