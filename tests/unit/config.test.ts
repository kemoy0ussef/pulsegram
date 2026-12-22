import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_HUB_PORT,
  ensureHubSecret,
  resolveConfig,
  saveConfigFile,
} from "../../src/core/config.js";
import { PulsegramError } from "../../src/core/errors.js";
import { createLogger, redactSecrets } from "../../src/core/logger.js";
import {
  hashPassword,
  verifyRegistrationPassword,
} from "../../src/core/password.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const workspaces: TempWorkspace[] = [];

const makeWorkspace = (): TempWorkspace => {
  const ws = createTempWorkspace("pulsegram-cfg-");
  workspaces.push(ws);
  return ws;
};

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

describe("config precedence and secret management", () => {
  it("resolves precedence: explicit > env > .env > config.json", () => {
    const ws = makeWorkspace();
    const fileHash = hashPassword("file-pass");
    saveConfigFile(ws.dir, {
      botToken: "111111111:FILE_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      registrationPasswordHash: fileHash,
      hubPort: 41_000,
    });

    writeFileSync(
      path.join(ws.dir, ".env"),
      [
        "PULSEGRAM_BOT_TOKEN=222222222:DOTENV_TOKEN_AAAAAAAAAAAAAAAAAAAA",
        "PULSEGRAM_REGISTER_PASSWORD=dotenv-pass",
        "PULSEGRAM_HUB_PORT=42000",
      ].join("\n"),
      "utf-8"
    );

    const fromDotEnv = resolveConfig(
      { dataDir: ws.dir, loadDotEnv: true, env: {} },
      { cwd: ws.dir }
    );
    expect(fromDotEnv.botToken).toBe(
      "222222222:DOTENV_TOKEN_AAAAAAAAAAAAAAAAAAAA"
    );
    expect(fromDotEnv.registrationPassword).toBe("dotenv-pass");
    expect(fromDotEnv.registrationPasswordHash).toBe(fileHash);
    expect(verifyRegistrationPassword("dotenv-pass", fromDotEnv)).toBe(true);
    expect(fromDotEnv.hubPort).toBe(42_000);

    const fromEnv = resolveConfig(
      {
        dataDir: ws.dir,
        loadDotEnv: true,
        env: {
          PULSEGRAM_BOT_TOKEN: "333333333:ENV_TOKEN_AAAAAAAAAAAAAAAAAAAAAAA",
          PULSEGRAM_REGISTER_PASSWORD: "env-pass",
        },
      },
      { cwd: ws.dir }
    );
    expect(fromEnv.botToken).toBe(
      "333333333:ENV_TOKEN_AAAAAAAAAAAAAAAAAAAAAAA"
    );
    expect(fromEnv.registrationPassword).toBe("env-pass");
    expect(fromEnv.hubPort).toBe(42_000);

    const fromExplicit = resolveConfig(
      {
        dataDir: ws.dir,
        botToken: "444444444:EXPLICIT_TOKEN_AAAAAAAAAAAAAAAAAA",
        registrationPassword: "explicit-pass",
        hubPort: 44_000,
        env: {
          PULSEGRAM_BOT_TOKEN: "333333333:ENV_TOKEN_AAAAAAAAAAAAAAAAAAAAAAA",
          PULSEGRAM_REGISTER_PASSWORD: "env-pass",
        },
      },
      { cwd: ws.dir }
    );
    expect(fromExplicit.botToken).toBe(
      "444444444:EXPLICIT_TOKEN_AAAAAAAAAAAAAAAAAA"
    );
    expect(fromExplicit.registrationPassword).toBe("explicit-pass");
    expect(fromExplicit.hubPort).toBe(44_000);
    expect(fromExplicit.isLocalHub).toBe(true);
  });

  it("throws PulsegramError(CONFIG_ERROR) when bot token is missing", () => {
    const ws = makeWorkspace();
    expect(() => resolveConfig({ dataDir: ws.dir, env: {} })).toThrow(
      PulsegramError
    );

    const relaxed = resolveConfig(
      { dataDir: ws.dir, env: {} },
      { requireAuth: false }
    );
    expect(relaxed.hubPort).toBe(DEFAULT_HUB_PORT);
  });

  it("generates and reuses hub.secret on disk", () => {
    const ws = makeWorkspace();
    const first = ensureHubSecret(ws.dir);
    const second = ensureHubSecret(ws.dir);
    expect(first).toHaveLength(64);
    expect(second).toBe(first);

    const resolved = resolveConfig({
      dataDir: ws.dir,
      botToken: "123456789:TEST_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      env: {},
    });
    expect(resolved.hubSecret).toBe(first);
  });

  it("redacts bot tokens, bearer tokens, and registered secrets in logs", () => {
    const token = "123456789:SUPER_SECRET_BOT_TOKEN_1234567890";
    const secret = "abcdef0123456789abcdef0123456789";
    const password = "my-registration-password";
    const lines: string[] = [];
    const logger = createLogger({
      level: "debug",
      secrets: [token, secret, password],
      write: (line) => {
        lines.push(line);
      },
    });

    logger.error(
      `Failed POST https://api.telegram.org/bot${token}/sendMessage`,
      {
        auth: `Bearer ${secret}`,
        password,
      }
    );

    expect(lines).toHaveLength(1);
    const [logged = ""] = lines;
    expect(logged).not.toContain(token);
    expect(logged).not.toContain(secret);
    expect(logged).not.toContain(password);
    expect(logged).toContain("/bot[REDACTED]/sendMessage");
    expect(redactSecrets(`token=${token}`)).not.toContain(token);
  });

  it("brackets IPv6 hubHost values cleanly and marks ::1 as local", () => {
    const ws = makeWorkspace();
    const cfg = resolveConfig({
      dataDir: ws.dir,
      botToken: "123456789:TEST_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      hubHost: "::1",
      hubPort: 47_821,
      env: {},
    });
    const parsed = new URL(cfg.hubUrl);
    expect(parsed.hostname).toBe("[::1]");
    expect(parsed.port).toBe("47821");
    expect(cfg.isLocalHub).toBe(true);
  });

  it("resolves adminUserId with precedence: explicit > env > .env > config.json", () => {
    const ws = makeWorkspace();
    saveConfigFile(ws.dir, {
      botToken: "111111111:FILE_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      adminUserId: 1001,
    });

    const fromFile = resolveConfig({ dataDir: ws.dir, env: {} });
    expect(fromFile.adminUserId).toBe(1001);

    writeFileSync(
      path.join(ws.dir, ".env"),
      "PULSEGRAM_ADMIN_USER_ID=2002\n",
      "utf-8"
    );
    const fromDotEnv = resolveConfig(
      { dataDir: ws.dir, loadDotEnv: true, env: {} },
      { cwd: ws.dir }
    );
    expect(fromDotEnv.adminUserId).toBe(2002);

    const fromEnv = resolveConfig(
      {
        dataDir: ws.dir,
        loadDotEnv: true,
        env: { PULSEGRAM_ADMIN_USER_ID: "3003" },
      },
      { cwd: ws.dir }
    );
    expect(fromEnv.adminUserId).toBe(3003);

    const fromExplicit = resolveConfig({
      dataDir: ws.dir,
      adminUserId: 4004,
      env: { PULSEGRAM_ADMIN_USER_ID: "3003" },
    });
    expect(fromExplicit.adminUserId).toBe(4004);
  });

  it("treats empty or whitespace PULSEGRAM_ADMIN_USER_ID as unset", () => {
    const ws = makeWorkspace();
    const cfgEmpty = resolveConfig({
      dataDir: ws.dir,
      botToken: "123456789:TEST_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      env: { PULSEGRAM_ADMIN_USER_ID: "" },
    });
    expect(cfgEmpty.adminUserId).toBeUndefined();

    const cfgWhitespace = resolveConfig({
      dataDir: ws.dir,
      botToken: "123456789:TEST_TOKEN_AAAAAAAAAAAAAAAAAAAAAA",
      env: { PULSEGRAM_ADMIN_USER_ID: "   " },
    });
    expect(cfgWhitespace.adminUserId).toBeUndefined();
  });
});
