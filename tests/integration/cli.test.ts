import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveConfig } from "../../src/core/config.js";
import { createLogger } from "../../src/core/logger.js";
import { isPasswordHash } from "../../src/core/password.js";
import { openPulsegramDatabase } from "../../src/db/database.js";
import { createRepositories } from "../../src/db/repositories.js";
import { stopDaemon } from "../../src/hub/lifecycle.js";
import { startHubDaemon } from "../../src/hub/server.js";
import type { HubDaemon } from "../../src/hub/server.js";
import { encodeCallbackData } from "../../src/telegram/callback.js";
import { abortableSleep } from "../../src/telegram/retry.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../../dist/cli.mjs");
const OWNER_ID = 77_000;
const SECOND_ID = 77_001;
const REG_PASSWORD = "cli-test-password";

let mockServer: MockTelegramServer;
const activeDaemons: HubDaemon[] = [];
const detachedCleanupTargets: {
  readonly dataDir: string;
  readonly hubPort: number;
  readonly pids: Set<number>;
}[] = [];
const workspaces: TempWorkspace[] = [];
let nextUpdateId = 30_000;

const allocateFreePort = async (): Promise<number> => {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  srv.close();
  await once(srv, "close");
  if (port <= 0) {
    throw new Error("Failed to allocate ephemeral TCP port");
  }
  return port;
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EPERM") {
      return true;
    }
    return false;
  }
};

const allocUpdateId = (): number => {
  nextUpdateId += 1;
  return nextUpdateId;
};

interface CliRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const runCliProcess = async (
  args: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly cwd?: string;
    readonly stdin?: string;
  } = {}
): Promise<CliRunResult> => {
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
    cwd: options.cwd ?? tmpdir(),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      COMSPEC: process.env.COMSPEC,
      ...options.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk);
  });

  const ac = new AbortController();
  const state: { code: number | null; error: Error | null } = {
    code: null,
    error: null,
  };
  child.once("error", (err) => {
    state.error = err;
    ac.abort();
  });
  child.once("close", (exitCode) => {
    state.code = exitCode;
    ac.abort();
  });

  if (options.stdin !== undefined) {
    child.stdin.write(options.stdin);
  }
  child.stdin.end();

  await once(ac.signal, "abort");
  if (state.error !== null) {
    throw state.error;
  }
  return {
    code: state.code,
    stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
    stderr: Buffer.concat(stderrChunks).toString("utf-8"),
  };
};

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  const step = async (): Promise<void> => {
    if (predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await abortableSleep(25);
    await step();
  };
  await step();
};

const setupHubEnv = async (): Promise<{
  readonly daemon: HubDaemon;
  readonly dataDir: string;
  readonly env: Record<string, string>;
}> => {
  const ws = createTempWorkspace("pulsegram-cli-test-");
  workspaces.push(ws);
  const dataDir = path.join(ws.dir, "data");
  const config = resolveConfig({
    botToken: mockServer.botToken,
    registrationPassword: REG_PASSWORD,
    dataDir,
    apiBaseUrl: mockServer.baseUrl,
    env: {},
  });
  const daemon = await startHubDaemon({
    config,
    listenPort: 0,
    logger: createLogger({ level: "silent" }),
    pollTimeoutSeconds: 1,
    sweeperIntervalMs: 50,
  });
  daemon.repos.upsertReceiver({
    userId: OWNER_ID,
    username: "owner",
    firstName: "Owner",
  });
  daemon.repos.upsertReceiver({
    userId: SECOND_ID,
    username: "bob",
    firstName: "Bob",
  });
  activeDaemons.push(daemon);

  const env: Record<string, string> = {
    PULSEGRAM_BOT_TOKEN: mockServer.botToken,
    PULSEGRAM_REGISTER_PASSWORD: REG_PASSWORD,
    PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
    PULSEGRAM_HUB_URL: daemon.hubUrl,
    PULSEGRAM_DATA_DIR: dataDir,
  };
  return { daemon, dataDir, env };
};

beforeAll(async () => {
  mockServer = await createMockTelegramServer({ mockPollCapMs: 120 });
});

afterEach(async () => {
  mockServer.reset();
  await Promise.all(
    detachedCleanupTargets.splice(0).map(async (target) => {
      try {
        const cfg = resolveConfig(
          {
            dataDir: target.dataDir,
            hubPort: target.hubPort,
            env: {},
          },
          { requireAuth: false }
        );
        await stopDaemon(cfg);
      } catch {
        // Best-effort graceful stop
      }
      for (const pid of target.pids) {
        if (isProcessAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited
          }
        }
      }
    })
  );
  await Promise.all(
    activeDaemons.splice(0).map(async (d) => {
      await d.close();
    })
  );
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

afterAll(async () => {
  await mockServer.close();
});

describe("CLI integration", () => {
  it("handles --help, --version, unknown flags, and runs cleanly from os.tmpdir()", async () => {
    const helpRes = await runCliProcess(["--help"], { cwd: tmpdir() });
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("Usage:");

    const versionRes = await runCliProcess(["--version"], { cwd: tmpdir() });
    expect(versionRes.code).toBe(0);
    expect(versionRes.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

    const badFlagRes = await runCliProcess(["--unknown-flag-xyz"], {
      cwd: tmpdir(),
    });
    expect(badFlagRes.code).toBe(1);
    expect(badFlagRes.stderr).toContain("Error");
  });

  it("runs init with --password without storing plaintext or leaking secrets", async () => {
    const ws = createTempWorkspace("pulsegram-cli-init-");
    workspaces.push(ws);
    const dataDir = path.join(ws.dir, "data");

    const explicitRes = await runCliProcess(
      [
        "init",
        "--token",
        mockServer.botToken,
        "--password",
        REG_PASSWORD,
        "--port",
        "47999",
        "--json",
      ],
      {
        env: {
          PULSEGRAM_DATA_DIR: dataDir,
          PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
        },
      }
    );

    expect(explicitRes.code).toBe(0);
    expect(explicitRes.stdout).not.toContain(mockServer.botToken);
    expect(explicitRes.stderr).not.toContain(mockServer.botToken);
    expect(explicitRes.stdout).not.toContain(REG_PASSWORD);

    const initJson = z
      .object({
        ok: z.boolean(),
        configPath: z.string(),
        passwordConfigured: z.boolean(),
        hubPort: z.number(),
      })
      .parse(JSON.parse(explicitRes.stdout));
    expect(initJson.ok).toBe(true);
    expect(initJson.passwordConfigured).toBe(true);
    expect(initJson.hubPort).toBe(47_999);
    expect(existsSync(initJson.configPath)).toBe(true);

    const saved = z
      .object({ registrationPasswordHash: z.string() })
      .parse(JSON.parse(readFileSync(initJson.configPath, "utf-8")));
    expect(isPasswordHash(saved.registrationPasswordHash)).toBe(true);
    expect(saved.registrationPasswordHash).not.toContain(REG_PASSWORD);
  });

  it("runs doctor returning exit 0 when healthy and exit 1 when unconfigured", async () => {
    const { env } = await setupHubEnv();
    const okRes = await runCliProcess(["doctor", "--json"], { env });
    expect(okRes.code).toBe(0);
    const parsedOk = z
      .object({
        ok: z.boolean(),
        checks: z.array(
          z.object({
            name: z.string(),
            status: z.string(),
            detail: z.string(),
          })
        ),
      })
      .parse(JSON.parse(okRes.stdout));
    expect(parsedOk.ok).toBe(true);
    expect(okRes.stdout).not.toContain(mockServer.botToken);

    const ws = createTempWorkspace("pulsegram-cli-doc-fail-");
    workspaces.push(ws);
    const failRes = await runCliProcess(["doctor", "--json"], {
      env: {
        PULSEGRAM_DATA_DIR: path.join(ws.dir, "empty"),
      },
    });
    expect(failRes.code).toBe(1);
  });

  it("supports send (--to/--all/stdin/buttons/file), edit, delete, receivers, messages, and daemon status", async () => {
    const { dataDir, env } = await setupHubEnv();

    // Missing --to/--all fails cleanly
    const missingTarget = await runCliProcess(["send", "oops"], { env });
    expect(missingTarget.code).toBe(1);

    // Unregistered receiver rejected
    const unregRes = await runCliProcess(["send", "oops", "--to", "999999"], {
      env,
    });
    expect(unregRes.code).toBe(1);
    expect(unregRes.stderr).toContain("AUTH_ERROR");

    // Broadcast with --all
    const bcastRes = await runCliProcess(
      ["send", "Broadcast text", "--all", "--json"],
      { env }
    );
    expect(bcastRes.code).toBe(0);
    const bcast = z
      .object({ total: z.number(), deliveredCount: z.number() })
      .parse(JSON.parse(bcastRes.stdout));
    expect(bcast.total).toBe(2);
    expect(bcast.deliveredCount).toBe(2);

    // Multi --to
    const multiToRes = await runCliProcess(
      ["send", "Two targets", "--to", "@owner", "--to", "@bob", "--json"],
      { env }
    );
    expect(multiToRes.code).toBe(0);

    const sendRes = await runCliProcess(
      [
        "send",
        "Deploy",
        "ready",
        "--to",
        "@owner",
        "--title",
        "Release",
        "--level",
        "success",
        "--field",
        "env=prod",
        "--buttons",
        "Approve=approve|Skip=skip",
        "--json",
      ],
      { env }
    );
    expect(sendRes.code).toBe(0);
    const sent = z
      .object({
        chatId: z.number(),
        telegramMessageId: z.number(),
        promptId: z.string(),
        shortId: z.string(),
      })
      .parse(JSON.parse(sendRes.stdout));
    expect(sent.chatId).toBe(OWNER_ID);
    expect(sent.telegramMessageId).toBeGreaterThan(0);

    const stdinRes = await runCliProcess(
      ["send", "--to", String(OWNER_ID), "--stdin", "--json"],
      {
        env,
        stdin: "Piped body text\n",
      }
    );
    expect(stdinRes.code).toBe(0);

    const localFile = path.join(dataDir, "report.txt");
    writeFileSync(localFile, "report contents", "utf-8");
    const fileRes = await runCliProcess(
      [
        "send",
        "--to",
        String(OWNER_ID),
        "--file",
        localFile,
        "--caption",
        "Nightly report",
        "--json",
      ],
      { env }
    );
    expect(fileRes.code).toBe(0);

    const editRes = await runCliProcess(
      [
        "edit",
        String(sent.telegramMessageId),
        "Updated text",
        "--to",
        String(OWNER_ID),
        "--json",
      ],
      { env }
    );
    expect(editRes.code).toBe(0);

    const msgsRes = await runCliProcess(
      [
        "messages",
        "--to",
        String(OWNER_ID),
        "--direction",
        "outbound",
        "--limit",
        "10",
        "--json",
      ],
      { env }
    );
    expect(msgsRes.code).toBe(0);
    const msgsJson = z
      .object({ count: z.number(), messages: z.array(z.unknown()) })
      .parse(JSON.parse(msgsRes.stdout));
    expect(msgsJson.count).toBeGreaterThanOrEqual(3);

    const delRes = await runCliProcess(
      [
        "delete",
        String(sent.telegramMessageId),
        "--to",
        String(OWNER_ID),
        "--json",
      ],
      { env }
    );
    expect(delRes.code).toBe(0);

    // receivers list & remove
    const listRes = await runCliProcess(["receivers", "list", "--json"], {
      env,
    });
    expect(listRes.code).toBe(0);
    const listJson = z
      .object({ count: z.number() })
      .parse(JSON.parse(listRes.stdout));
    expect(listJson.count).toBe(2);

    const removeRes = await runCliProcess(
      ["receivers", "remove", "@bob", "--json"],
      { env }
    );
    expect(removeRes.code).toBe(0);

    const statusRes = await runCliProcess(["daemon", "status", "--json"], {
      env,
    });
    expect(statusRes.code).toBe(0);
    const statusJson = z
      .object({ running: z.boolean() })
      .parse(JSON.parse(statusRes.stdout));
    expect(statusJson.running).toBe(true);
  });

  it("maps ask/wait outcomes to exit codes 0 (matched), 2 (timeout), 3 (unmatched), and 4 (cancelled)", async () => {
    const { daemon, env } = await setupHubEnv();

    // Exit 0: button tap match
    const askOkPromise = runCliProcess(
      [
        "ask",
        "Approve deploy?",
        "--to",
        String(OWNER_ID),
        "--buttons",
        "Yes=yes|No=no",
        "--match",
        "yes",
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    const [promptOk] = daemon.repos.listPrompts({ status: "pending" });
    if (promptOk === undefined) {
      throw new Error("Expected pending prompt");
    }
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      callback_query: {
        id: "cb-cli-ok",
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        data: encodeCallbackData(promptOk.shortId, 0),
        message: {
          message_id: promptOk.telegramMessageId ?? 1,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
          text: promptOk.text,
        },
      },
    });
    const askOk = await askOkPromise;
    expect(askOk.code).toBe(0);
    const okPayload = z
      .object({ status: z.string(), matched: z.boolean(), value: z.string() })
      .parse(JSON.parse(askOk.stdout));
    expect(okPayload.matched).toBe(true);
    expect(okPayload.value).toBe("yes");

    // Exit 3: unmatched reply
    const askUnmatchedPromise = runCliProcess(
      [
        "ask",
        "Type CONFIRM",
        "--to",
        String(OWNER_ID),
        "--match",
        "CONFIRM",
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 950,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "maybe",
      },
    });
    const askUnmatched = await askUnmatchedPromise;
    expect(askUnmatched.code).toBe(3);

    // Exit 2: timeout
    const askTimeout = await runCliProcess(
      [
        "ask",
        "Quick timeout?",
        "--to",
        String(OWNER_ID),
        "--timeout",
        "200ms",
        "--json",
      ],
      { env }
    );
    expect(askTimeout.code).toBe(2);

    // Exit 4: cancelled via CLI cancel
    const askCancelPromise = runCliProcess(
      [
        "ask",
        "Will be cancelled",
        "--to",
        String(OWNER_ID),
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    await waitForCondition(() =>
      daemon.repos
        .listPrompts({ status: "pending" })
        .some((p) => p.text === "Will be cancelled")
    );
    const cancelRes = await runCliProcess(["cancel", "all", "--json"], { env });
    expect(cancelRes.code).toBe(0);
    const askCancelled = await askCancelPromise;
    expect(askCancelled.code).toBe(4);

    // Deferred send + wait <telegramMessageId>
    const sendRes = await runCliProcess(
      ["send", "Check this", "--to", String(OWNER_ID), "--json"],
      { env }
    );
    const sent = z
      .object({ telegramMessageId: z.number() })
      .parse(JSON.parse(sendRes.stdout));
    const waitPromise = runCliProcess(
      [
        "wait",
        String(sent.telegramMessageId),
        "--to",
        String(OWNER_ID),
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 960,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        reply_to_message: {
          message_id: sent.telegramMessageId,
          date: 1_700_000_000,
          chat: { id: OWNER_ID, type: "private" },
        },
        text: "Looks good",
      },
    });
    const waitRes = await waitPromise;
    expect(waitRes.code).toBe(0);
    const waitPayload = z
      .object({ status: z.string(), text: z.string() })
      .parse(JSON.parse(waitRes.stdout));
    expect(waitPayload.text).toBe("Looks good");
  });

  it("manages detached daemon start, send, restart, and stop without leaving zombie OS processes", async () => {
    const ws = createTempWorkspace("pulsegram-cli-detached-");
    workspaces.push(ws);
    const dataDir = path.join(ws.dir, "data");
    const hubPort = await allocateFreePort();
    const pids = new Set<number>();
    detachedCleanupTargets.push({ dataDir, hubPort, pids });

    const db = openPulsegramDatabase(dataDir);
    createRepositories(db).upsertReceiver({
      userId: OWNER_ID,
      username: "owner",
    });
    db.close();

    const env: Record<string, string> = {
      PULSEGRAM_BOT_TOKEN: mockServer.botToken,
      PULSEGRAM_REGISTER_PASSWORD: REG_PASSWORD,
      PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
      PULSEGRAM_HUB_PORT: String(hubPort),
      PULSEGRAM_DATA_DIR: dataDir,
    };

    const startRes = await runCliProcess(["daemon", "start", "--json"], {
      env,
      cwd: tmpdir(),
    });
    expect(startRes.code).toBe(0);
    const started = z
      .object({ running: z.boolean(), pid: z.number().int().positive() })
      .parse(JSON.parse(startRes.stdout));
    expect(started.running).toBe(true);
    pids.add(started.pid);

    const statusRes = await runCliProcess(["daemon", "status", "--json"], {
      env,
      cwd: tmpdir(),
    });
    expect(statusRes.code).toBe(0);
    const status = z
      .object({ running: z.boolean(), pid: z.number().int().positive() })
      .parse(JSON.parse(statusRes.stdout));
    expect(status.running).toBe(true);
    expect(status.pid).toBe(started.pid);

    const sendRes = await runCliProcess(
      ["send", "Hello via detached daemon", "--to", String(OWNER_ID), "--json"],
      { env, cwd: tmpdir() }
    );
    expect(sendRes.code).toBe(0);
    const sent = z
      .object({ deliveredVia: z.string(), telegramMessageId: z.number() })
      .parse(JSON.parse(sendRes.stdout));
    expect(sent.deliveredVia).toBe("hub");

    const restartRes = await runCliProcess(["daemon", "restart", "--json"], {
      env,
      cwd: tmpdir(),
    });
    expect(restartRes.code).toBe(0);
    const restarted = z
      .object({ running: z.boolean(), pid: z.number().int().positive() })
      .parse(JSON.parse(restartRes.stdout));
    expect(restarted.running).toBe(true);
    expect(restarted.pid).not.toBe(started.pid);
    pids.add(restarted.pid);

    // Original process should have exited cleanly
    await waitForCondition(() => !isProcessAlive(started.pid), 2000);
    expect(isProcessAlive(started.pid)).toBe(false);

    const stopRes = await runCliProcess(["daemon", "stop", "--json"], {
      env,
      cwd: tmpdir(),
    });
    expect(stopRes.code).toBe(0);
    const stopped = z
      .object({ stopped: z.boolean() })
      .parse(JSON.parse(stopRes.stdout));
    expect(stopped.stopped).toBe(true);

    // Regression check for /v1/admin/shutdown zombie bug: OS process must exit cleanly
    await waitForCondition(() => !isProcessAlive(restarted.pid), 2000);
    expect(isProcessAlive(restarted.pid)).toBe(false);
  });

  it("handles concurrent auto-spawn from two simultaneous CLI sends cleanly", async () => {
    const ws = createTempWorkspace("pulsegram-cli-concurrent-");
    workspaces.push(ws);
    const dataDir = path.join(ws.dir, "data");
    const hubPort = await allocateFreePort();
    const pids = new Set<number>();
    detachedCleanupTargets.push({ dataDir, hubPort, pids });

    const db = openPulsegramDatabase(dataDir);
    createRepositories(db).upsertReceiver({
      userId: OWNER_ID,
      username: "owner",
    });
    db.close();

    const env: Record<string, string> = {
      PULSEGRAM_BOT_TOKEN: mockServer.botToken,
      PULSEGRAM_REGISTER_PASSWORD: REG_PASSWORD,
      PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
      PULSEGRAM_HUB_PORT: String(hubPort),
      PULSEGRAM_DATA_DIR: dataDir,
    };

    const [resA, resB] = await Promise.all([
      runCliProcess(
        ["send", "Concurrent A", "--to", String(OWNER_ID), "--json"],
        { env, cwd: tmpdir() }
      ),
      runCliProcess(
        ["send", "Concurrent B", "--to", String(OWNER_ID), "--json"],
        { env, cwd: tmpdir() }
      ),
    ]);

    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    const parsedA = z
      .object({ deliveredVia: z.string() })
      .parse(JSON.parse(resA.stdout));
    const parsedB = z
      .object({ deliveredVia: z.string() })
      .parse(JSON.parse(resB.stdout));
    expect(parsedA.deliveredVia).toBe("hub");
    expect(parsedB.deliveredVia).toBe("hub");

    const statusRes = await runCliProcess(["daemon", "status", "--json"], {
      env,
      cwd: tmpdir(),
    });
    const status = z
      .object({ running: z.boolean(), pid: z.number().int().positive() })
      .parse(JSON.parse(statusRes.stdout));
    expect(status.running).toBe(true);
    pids.add(status.pid);

    const stopRes = await runCliProcess(["daemon", "stop", "--json"], {
      env,
      cwd: tmpdir(),
    });
    expect(stopRes.code).toBe(0);
    await waitForCondition(() => !isProcessAlive(status.pid), 2000);
    expect(isProcessAlive(status.pid)).toBe(false);
  });

  it("extracts subcommand token accurately when flag values match subcommand names and rejects unknown pre-subcommand flags", async () => {
    const { daemon, env } = await setupHubEnv();
    const ws = createTempWorkspace("pulsegram-cli-argtok-");
    workspaces.push(ws);
    const dirNamedSend = path.join(ws.dir, "send");

    const okRes = await runCliProcess(
      [
        "--data-dir",
        dirNamedSend,
        "--hub-url",
        daemon.hubUrl,
        "send",
        "ok",
        "--to",
        String(OWNER_ID),
        "--json",
      ],
      {
        env: {
          ...env,
          PULSEGRAM_HUB_SECRET: daemon.hubSecret,
        },
        cwd: tmpdir(),
      }
    );
    expect(okRes.code).toBe(0);
    const sent = z
      .object({ deliveredVia: z.string() })
      .parse(JSON.parse(okRes.stdout));
    expect(sent.deliveredVia).toBe("hub");

    const badPreFlag = await runCliProcess(["--unknown-flag", "foo"], {
      cwd: tmpdir(),
    });
    expect(badPreFlag.code).toBe(1);
    expect(badPreFlag.stderr).toMatch(/Unknown option/iu);
    expect(badPreFlag.stderr).not.toMatch(/Unknown command/iu);
  });

  it("honors case-insensitivity by default for --regex, respects --case-sensitive, rejects --match + --regex, and recovers corrupted config.json on init --force", async () => {
    const { daemon, env } = await setupHubEnv();

    // Conflicting --match and --regex must fail with exit 1
    const conflictRes = await runCliProcess(
      [
        "ask",
        "Conflict?",
        "--to",
        String(OWNER_ID),
        "--match",
        "yes",
        "--regex",
        "^yes$",
      ],
      { env }
    );
    expect(conflictRes.code).toBe(1);
    expect(conflictRes.stderr).toMatch(
      /Cannot specify both --match and --regex/iu
    );

    // Default --regex is case-insensitive
    const regexInsensitivePromise = runCliProcess(
      [
        "ask",
        "Say ok",
        "--to",
        String(OWNER_ID),
        "--regex",
        "^ok$",
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 970,
        date: 1_700_000_000,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "OK",
      },
    });
    const regexInsensitive = await regexInsensitivePromise;
    expect(regexInsensitive.code).toBe(0);

    // --regex with --case-sensitive rejects wrong case (exit 3)
    const regexSensitivePromise = runCliProcess(
      [
        "ask",
        "Say ok exact",
        "--to",
        String(OWNER_ID),
        "--regex",
        "^ok$",
        "--case-sensitive",
        "--timeout",
        "5s",
        "--json",
      ],
      { env }
    );
    await waitForCondition(() => daemon.repos.countPendingPrompts() === 1);
    mockServer.pushUpdate({
      update_id: allocUpdateId(),
      message: {
        message_id: 971,
        date: 1_700_000_001,
        chat: { id: OWNER_ID, type: "private" },
        from: { id: OWNER_ID, is_bot: false, first_name: "Owner" },
        text: "OK",
      },
    });
    const regexSensitive = await regexSensitivePromise;
    expect(regexSensitive.code).toBe(3);

    // init --force overwrites a corrupted config.json cleanly
    const ws = createTempWorkspace("pulsegram-cli-corrupt-");
    workspaces.push(ws);
    writeFileSync(path.join(ws.dir, "config.json"), "{corrupted json", "utf-8");
    const recoverRes = await runCliProcess(
      [
        "init",
        "--token",
        mockServer.botToken,
        "--password",
        REG_PASSWORD,
        "--force",
        "--json",
      ],
      {
        env: {
          PULSEGRAM_DATA_DIR: ws.dir,
          PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
        },
      }
    );
    expect(recoverRes.code).toBe(0);
    const recoveredRaw = readFileSync(
      path.join(ws.dir, "config.json"),
      "utf-8"
    );
    expect(recoveredRaw).toContain("registrationPasswordHash");
  });

  it("runs receivers list and send against a remote hub without PULSEGRAM_BOT_TOKEN and displays @username or (no @username)", async () => {
    const { daemon } = await setupHubEnv();
    const noHandleId = 77_002;
    daemon.repos.upsertReceiver({
      userId: noHandleId,
      username: null,
      firstName: "NoHandle",
    });

    const emptyWs = createTempWorkspace("pulsegram-cli-remote-");
    workspaces.push(emptyWs);
    const remoteEnv: Record<string, string> = {
      PULSEGRAM_HUB_URL: daemon.hubUrl,
      PULSEGRAM_HUB_SECRET: daemon.hubSecret,
      PULSEGRAM_DATA_DIR: path.join(emptyWs.dir, "empty-data"),
    };

    const humanRes = await runCliProcess(
      ["receivers", "list", "--mode", "hub", "--no-fallback"],
      { env: remoteEnv }
    );
    expect(humanRes.code).toBe(0);
    expect(humanRes.stdout).toContain(`${String(OWNER_ID)} @owner (Owner)`);
    expect(humanRes.stdout).toContain(
      `${String(noHandleId)} (no @username) (NoHandle)`
    );

    const jsonRes = await runCliProcess(
      [
        "receivers",
        "list",
        "--hub-url",
        daemon.hubUrl,
        "--mode",
        "hub",
        "--no-fallback",
        "--json",
      ],
      {
        env: {
          PULSEGRAM_HUB_SECRET: daemon.hubSecret,
          PULSEGRAM_DATA_DIR: path.join(emptyWs.dir, "empty-data"),
        },
      }
    );
    expect(jsonRes.code).toBe(0);
    const parsedList = z
      .object({
        count: z.number(),
        receivers: z.array(
          z.object({
            userId: z.number(),
            username: z.string().nullable(),
            firstName: z.string().nullable(),
            lastName: z.string().nullable(),
            registeredAt: z.number(),
            mutedUntil: z.number().nullable(),
          })
        ),
      })
      .parse(JSON.parse(jsonRes.stdout));
    expect(parsedList.count).toBe(3);
    expect(
      parsedList.receivers.find((r) => r.userId === OWNER_ID)?.username
    ).toBe("owner");
    expect(
      parsedList.receivers.find((r) => r.userId === noHandleId)?.username
    ).toBeNull();

    const sendRes = await runCliProcess(
      [
        "send",
        "Remote hub message without bot token",
        "--to",
        "@owner",
        "--mode",
        "hub",
        "--no-fallback",
        "--json",
      ],
      { env: remoteEnv }
    );
    expect(sendRes.code).toBe(0);
    const sent = z
      .object({ deliveredVia: z.string(), chatId: z.number() })
      .parse(JSON.parse(sendRes.stdout));
    expect(sent.deliveredVia).toBe("hub");
    expect(sent.chatId).toBe(OWNER_ID);
  });

  it("supports setting, showing, and clearing bot admin via init --admin and admin CLI", async () => {
    const ws = createTempWorkspace("pulsegram-cli-admin-");
    workspaces.push(ws);

    const initRes = await runCliProcess(
      [
        "init",
        "--token",
        mockServer.botToken,
        "--password",
        "admin-init-pass",
        "--admin",
        "123456789",
        "--json",
      ],
      {
        env: {
          PULSEGRAM_DATA_DIR: ws.dir,
          PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
        },
      }
    );
    expect(initRes.code).toBe(0);
    const initJson = z
      .object({ ok: z.boolean(), adminUserId: z.number().nullable() })
      .parse(JSON.parse(initRes.stdout));
    expect(initJson.adminUserId).toBe(123_456_789);

    const showRes = await runCliProcess(["admin", "show", "--json"], {
      env: { PULSEGRAM_DATA_DIR: ws.dir },
    });
    expect(showRes.code).toBe(0);
    const showJson = z
      .object({
        adminUserId: z.number().nullable(),
        source: z.string().nullable(),
      })
      .parse(JSON.parse(showRes.stdout));
    expect(showJson.adminUserId).toBe(123_456_789);
    expect(showJson.source).toBe("config.json");

    const setRes = await runCliProcess(
      ["admin", "set", "987654321", "--json"],
      {
        env: { PULSEGRAM_DATA_DIR: ws.dir },
      }
    );
    expect(setRes.code).toBe(0);
    expect(
      z.object({ adminUserId: z.number() }).parse(JSON.parse(setRes.stdout))
        .adminUserId
    ).toBe(987_654_321);

    const clearRes = await runCliProcess(["admin", "clear", "--json"], {
      env: { PULSEGRAM_DATA_DIR: ws.dir },
    });
    expect(clearRes.code).toBe(0);
    expect(
      z
        .object({ adminUserId: z.number().nullable() })
        .parse(JSON.parse(clearRes.stdout)).adminUserId
    ).toBeNull();
  });

  it("clears bot_state password hash on init --force --password and allows empty PULSEGRAM_ADMIN_USER_ID", async () => {
    const ws = createTempWorkspace("pulsegram-cli-init-pwd-");
    workspaces.push(ws);

    const daemon = await startHubDaemon({
      config: resolveConfig({
        botToken: mockServer.botToken,
        registrationPassword: "old-pass",
        adminUserId: OWNER_ID,
        hubHost: "127.0.0.1",
        dataDir: ws.dir,
        apiBaseUrl: mockServer.baseUrl,
        env: {},
      }),
      listenPort: 0,
      logger: createLogger({ level: "silent" }),
      pollTimeoutSeconds: 1,
      sweeperIntervalMs: 50,
      sseHeartbeatMs: 5000,
    });
    daemon.repos.setState("registration_password_hash", "scrypt$stale$hash");
    daemon.repos.setState(
      "registration_password_base_fingerprint",
      "stale-fingerprint"
    );
    await daemon.close();

    const initRes = await runCliProcess(
      [
        "init",
        "--force",
        "--token",
        mockServer.botToken,
        "--password",
        "fresh-init-pass",
        "--json",
      ],
      {
        env: {
          PULSEGRAM_DATA_DIR: ws.dir,
          PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
          PULSEGRAM_ADMIN_USER_ID: "",
        },
      }
    );
    expect(initRes.code).toBe(0);

    const restarted = await startHubDaemon({
      config: resolveConfig({
        dataDir: ws.dir,
        apiBaseUrl: mockServer.baseUrl,
        env: {},
      }),
      listenPort: 0,
      logger: createLogger({ level: "silent" }),
      pollTimeoutSeconds: 1,
      sweeperIntervalMs: 50,
      sseHeartbeatMs: 5000,
    });
    activeDaemons.push(restarted);
    expect(restarted.repos.getState("registration_password_hash")).toBeNull();
    expect(
      restarted.repos.getState("registration_password_base_fingerprint")
    ).toBeNull();
  });
});
