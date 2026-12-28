import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PulsegramError } from "../../src/core/errors.js";
import { createLogger } from "../../src/core/logger.js";
import {
  getDaemonLockPath,
  getDaemonPidPath,
  getHubHealthTimeoutMs,
  LOCAL_HUB_HEALTH_TIMEOUT_MS,
  probeHubHealth,
  probeHubHealthWithReason,
  REMOTE_HUB_HEALTH_TIMEOUT_MS,
  stopDaemon,
} from "../../src/hub/lifecycle.js";
import { createClient } from "../../src/sdk/client.js";
import { createTempWorkspace } from "../helpers/test-env.js";

const originalFetch = globalThis.fetch;

const extractRequestUrl = (input: Parameters<typeof fetch>[0] | undefined) => {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input?.url;
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("hub health probe helpers", () => {
  it("selects 800ms for local hubs and 5000ms for remote hubs", () => {
    expect(LOCAL_HUB_HEALTH_TIMEOUT_MS).toBe(800);
    expect(REMOTE_HUB_HEALTH_TIMEOUT_MS).toBe(5000);
    expect(getHubHealthTimeoutMs("http://127.0.0.1:47821")).toBe(800);
    expect(getHubHealthTimeoutMs("http://localhost:47821")).toBe(800);
    expect(getHubHealthTimeoutMs("http://[::1]:47821")).toBe(800);
    expect(
      getHubHealthTimeoutMs("https://pulsegram.16-170-141-19.sslip.io")
    ).toBe(5000);
  });

  it("returns ok with health payload on HTTP 200", async () => {
    globalThis.fetch = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        await Promise.resolve(
          Response.json(
            {
              ok: true,
              version: "0.2.0",
              uptimeMs: 123,
              pid: 42,
            },
            { status: 200 }
          )
        )
    );

    const result = await probeHubHealthWithReason("https://hub.example.com");
    expect(result).toEqual({
      ok: true,
      health: { ok: true, version: "0.2.0", uptimeMs: 123, pid: 42 },
    });
    expect(await probeHubHealth("https://hub.example.com")).toEqual({
      ok: true,
      version: "0.2.0",
      uptimeMs: 123,
      pid: 42,
    });
  });

  it("reports timeout with cause when fetch aborts with TimeoutError", async () => {
    const timeoutError = new DOMException(
      "The operation timed out.",
      "TimeoutError"
    );
    globalThis.fetch = vi.fn<typeof fetch>().mockRejectedValue(timeoutError);

    const result = await probeHubHealthWithReason(
      "https://hub.example.com",
      5000
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("timeout");
      expect(result.detail).toContain("5000ms");
      expect(result.cause).toBe(timeoutError);
    }
  });

  it("reports http_status on non-200 response", async () => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Bad Gateway", { status: 502 }));

    const result = await probeHubHealthWithReason("https://hub.example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("http_status");
      expect(result.status).toBe(502);
      expect(result.detail).toContain("502");
    }
  });

  it("reports invalid_body on malformed JSON or wrong schema", async () => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 200 }));

    const badJson = await probeHubHealthWithReason("https://hub.example.com");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.reason).toBe("invalid_body");
    }

    const badSchema = await probeHubHealthWithReason("https://hub.example.com");
    expect(badSchema.ok).toBe(false);
    if (!badSchema.ok) {
      expect(badSchema.reason).toBe("invalid_body");
    }
  });

  it("reports network_error with cause on connection failure", async () => {
    const netError = new TypeError("fetch failed");
    globalThis.fetch = vi.fn<typeof fetch>().mockRejectedValue(netError);

    const result = await probeHubHealthWithReason("https://hub.example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("network_error");
      expect(result.detail).toContain("fetch failed");
      expect(result.cause).toBe(netError);
    }
  });
});

describe("ensureHubReady remote vs local behavior", () => {
  it("skips /v1/health pre-probe for remote hubs in hub mode", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        {
          ok: true,
          polling: true,
          conflict: false,
          lastError: null,
          lastUpdateId: 1,
          pendingPrompts: 0,
          receiverCount: 2,
          uptimeMs: 5000,
          version: "0.2.0",
        },
        { status: 200 }
      )
    );
    globalThis.fetch = fetchMock;

    const client = createClient({
      mode: "hub",
      autoSpawnDaemon: false,
      fallbackToDirect: false,
      hubUrl: "https://hub.example.com",
      hubSecret: "test-secret-value-123456",
      loadDotEnv: false,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    const status = await client.getStatus();
    expect(status.version).toBe("0.2.0");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl] = fetchMock.mock.calls[0] ?? [];
    expect(extractRequestUrl(calledUrl)).toBe(
      "https://hub.example.com/v1/status"
    );
  });

  it("propagates HUB_UNAVAILABLE with underlying cause on remote hub network failure", async () => {
    const rootCause = new TypeError("connect ECONNREFUSED");
    globalThis.fetch = vi.fn<typeof fetch>().mockRejectedValue(rootCause);

    const client = createClient({
      mode: "hub",
      autoSpawnDaemon: false,
      fallbackToDirect: false,
      hubUrl: "https://hub.example.com",
      hubSecret: "test-secret-value-123456",
      loadDotEnv: false,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    try {
      await client.getStatus();
      expect.unreachable("Expected getStatus to throw PulsegramError");
    } catch (error) {
      expect(error).toBeInstanceOf(PulsegramError);
      if (error instanceof PulsegramError) {
        expect(error.code).toBe("HUB_UNAVAILABLE");
        expect(error.cause).toBe(rootCause);
      }
    }
  });

  it("still probes /v1/health with 800ms for local hubs and surfaces probe detail and cause", async () => {
    const timeoutError = new DOMException(
      "The operation timed out.",
      "TimeoutError"
    );
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(timeoutError);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    globalThis.fetch = fetchMock;

    const client = createClient({
      mode: "hub",
      autoSpawnDaemon: false,
      fallbackToDirect: false,
      hubUrl: "http://127.0.0.1:47821",
      hubSecret: "test-secret-value-123456",
      loadDotEnv: false,
      logger: createLogger({ level: "silent" }),
      env: {},
    });

    try {
      await client.getStatus();
      expect.unreachable("Expected getStatus to throw PulsegramError");
    } catch (error) {
      expect(error).toBeInstanceOf(PulsegramError);
      if (error instanceof PulsegramError) {
        expect(error.code).toBe("HUB_UNAVAILABLE");
        expect(error.message).toContain("800ms");
        expect(error.cause).toBe(timeoutError);
      }
    }

    expect(timeoutSpy).toHaveBeenCalledWith(LOCAL_HUB_HEALTH_TIMEOUT_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl] = fetchMock.mock.calls[0] ?? [];
    expect(calledUrl).toBeDefined();
    expect(extractRequestUrl(calledUrl)).toBe(
      "http://127.0.0.1:47821/v1/health"
    );
  });
});

describe("stopDaemon remote safety", () => {
  it("never calls process.kill or removes local pid/lock files for a remote hubUrl", async () => {
    const ws = createTempWorkspace("pulsegram-stop-remote-");
    try {
      const pidPath = getDaemonPidPath(ws.dir);
      const lockPath = getDaemonLockPath(ws.dir);
      writeFileSync(pidPath, `${String(process.pid)}\n`, "utf-8");
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          startedAt: Date.now(),
          host: "127.0.0.1",
          port: 47_821,
        }),
        "utf-8"
      );

      globalThis.fetch = vi
        .fn<typeof fetch>()
        .mockImplementation(async (input) => {
          const url = extractRequestUrl(input) ?? "";
          if (url.endsWith("/v1/health")) {
            return await Promise.resolve(
              Response.json(
                {
                  ok: true,
                  version: "0.2.2",
                  uptimeMs: 1000,
                  pid: process.pid,
                },
                { status: 200 }
              )
            );
          }
          throw new Error("shutdown unreachable");
        });

      const killSpy = vi.spyOn(process, "kill");
      const stopped = await stopDaemon(
        {
          dataDir: path.join(ws.dir),
          hubUrl: "https://remote-hub.example.com",
          hubSecret: "secret-123",
        },
        150
      );

      expect(stopped).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
      expect(existsSync(pidPath)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      ws.cleanup();
    }
  });
});
