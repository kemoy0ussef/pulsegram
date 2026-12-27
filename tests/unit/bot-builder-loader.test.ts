import { writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createBot,
  defineBot,
  resolveBotExtensionInput,
} from "../../src/bot/builder.js";
import { loadBotExtensionFromFile } from "../../src/bot/loader.js";
import type { BotExtension } from "../../src/bot/types.js";
import { PulsegramError } from "../../src/core/errors.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import { createTempWorkspace } from "../helpers/test-env.js";
import type { TempWorkspace } from "../helpers/test-env.js";

const workspaces: TempWorkspace[] = [];

const makeTempDir = (): string => {
  const ws = createTempWorkspace("pulsegram-bot-loader-");
  workspaces.push(ws);
  return ws.dir;
};

afterEach(() => {
  while (workspaces.length > 0) {
    workspaces.pop()?.cleanup();
  }
});

describe("defineBot & resolveBotExtensionInput", () => {
  it("supports fluent chaining and command/action overloads", () => {
    const bot = defineBot()
      .menuButton({
        id: "profile",
        label: "Profile",
        handler: async () => {
          await Promise.resolve();
        },
      })
      .command("ping", async (ctx) => {
        await ctx.reply("pong");
      })
      .command(
        "echo",
        { description: "Echo input", access: "any" },
        async (ctx) => {
          await ctx.reply(ctx.args);
        }
      )
      .command({
        name: "info",
        description: "Show info",
        handler: async (ctx) => {
          await ctx.reply("info");
        },
      })
      .action("like", async (ctx) => {
        await ctx.answer("Liked");
      })
      .action("ban", { access: "admin" }, async (ctx) => {
        await ctx.answer("Banned");
      })
      .action({
        id: "close",
        access: "registered",
        handler: async (ctx) => {
          await ctx.clearButtons();
        },
      })
      .stage("afterRegister", "Welcome aboard!")
      .use(async (_ctx, proceed) => {
        await proceed();
      })
      .onMessage(async () => {
        await Promise.resolve();
      })
      .onError(async () => {
        await Promise.resolve();
      });

    const ext = bot.toExtension();

    expect(ext.menuButtons?.map((b) => b.id)).toEqual(["profile"]);
    expect(ext.commands?.map((c) => c.name)).toEqual(["ping", "echo", "info"]);
    expect(ext.commands?.[1]?.access).toBe("any");
    expect(ext.actions?.map((a) => a.id)).toEqual(["like", "ban", "close"]);
    expect(ext.actions?.[1]?.access).toBe("admin");
    expect(ext.stages?.afterRegister).toBe("Welcome aboard!");
    expect(ext.middleware?.length).toBe(1);
    expect(ext.onMessage).toBeTypeOf("function");
    expect(ext.onError).toBeTypeOf("function");
    expect(resolveBotExtensionInput(bot)?.commands?.length).toBe(3);
  });

  it("merges keyboard, registration, and copy without mutating caller inputs", () => {
    const initialHide: ["mute"] = ["mute"];
    const initialExt: BotExtension = {
      registration: { mode: "password" },
      keyboard: {
        hideBuiltins: initialHide,
        builtinLabels: { status: "System Status" },
      },
      copy: {
        startCommandDescription: "Start bot",
        buttons: { refresh: "Reload" },
        messages: { helpHtml: "Initial help" },
      },
    };

    const bot = defineBot(initialExt)
      .keyboard({
        hideBuiltins: ["mute", "leave"],
        builtinLabels: { leave: "Exit" },
        inputFieldPlaceholder: "Type a command...",
      })
      .registration({ mode: "open" })
      .copy({
        buttons: { cancel: "Abort" },
        toasts: { cancelled: "Aborted!" },
        messages: { unmutedHtml: "Alerts active" },
      });

    const ext = bot.toExtension();

    expect(ext.registration?.mode).toBe("open");
    expect(ext.keyboard?.hideBuiltins).toEqual(["mute", "leave"]);
    expect(ext.keyboard?.builtinLabels).toEqual({
      status: "System Status",
      leave: "Exit",
    });
    expect(ext.keyboard?.inputFieldPlaceholder).toBe("Type a command...");
    expect(ext.copy?.startCommandDescription).toBe("Start bot");
    expect(ext.copy?.buttons).toEqual({ refresh: "Reload", cancel: "Abort" });
    expect(ext.copy?.toasts).toEqual({ cancelled: "Aborted!" });
    expect(ext.copy?.messages).toEqual({
      helpHtml: "Initial help",
      unmutedHtml: "Alerts active",
    });

    // Verify caller's initial object was not mutated
    expect(initialExt.registration?.mode).toBe("password");
    expect(initialExt.keyboard?.hideBuiltins).toEqual(["mute"]);
    expect(initialExt.copy?.buttons).toEqual({ refresh: "Reload" });

    // Verify resolveBotExtensionInput handles undefined and plain BotExtension
    expect(resolveBotExtensionInput(undefined)).toBeUndefined();
    expect(resolveBotExtensionInput(initialExt)).toBe(initialExt);
  });

  it("validates eagerly in toExtension() and throws on invalid definitions", () => {
    const badCommandBot = defineBot().command("INVALID COMMAND!", async () => {
      await Promise.resolve();
    });

    expect(() => badCommandBot.toExtension()).toThrow(PulsegramError);

    const duplicateActionBot = defineBot()
      .action("dup", async () => {
        await Promise.resolve();
      })
      .action("dup", async () => {
        await Promise.resolve();
      });

    expect(() => duplicateActionBot.toExtension()).toThrow(PulsegramError);
  });

  it("forwards env and loadDotEnv cleanly in createBot()", async () => {
    const mockServer = await createMockTelegramServer();
    const dir = makeTempDir();
    try {
      const bot = createBot({
        dataDir: dir,
        loadDotEnv: false,
        env: {
          PULSEGRAM_BOT_TOKEN: mockServer.botToken,
          PULSEGRAM_API_BASE_URL: mockServer.baseUrl,
          PULSEGRAM_HUB_PORT: "49123",
        },
      }).registration({ mode: "open" });

      const running = await bot.start({ listenPort: 0 });
      try {
        expect(running.hubUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
        const status = await running.client.getStatus();
        expect(status.ok).toBe(true);
      } finally {
        await running.stop();
      }
    } finally {
      await mockServer.close();
    }
  });
});

describe("loadBotExtensionFromFile", () => {
  it("loads default plain BotExtension export", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "ext-plain.mjs");
    writeFileSync(
      file,
      `export default {
        registration: { mode: "open" },
        commands: [{ name: "hello", handler: async () => {} }],
      };\n`,
      "utf-8"
    );

    const ext = await loadBotExtensionFromFile(file);
    expect(ext.registration?.mode).toBe("open");
    expect(ext.commands?.[0]?.name).toBe("hello");
  });

  it("loads default defineBot() builder export", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "ext-builder.mjs");
    writeFileSync(
      file,
      `export default {
        toExtension() {
          return {
            registration: { mode: "open" },
            actions: [{ id: "ok", handler: async () => {} }],
          };
        },
      };\n`,
      "utf-8"
    );

    const ext = await loadBotExtensionFromFile(file);
    expect(ext.registration?.mode).toBe("open");
    expect(ext.actions?.[0]?.id).toBe("ok");
  });

  it("loads named extension export", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "ext-named.mjs");
    writeFileSync(
      file,
      `export const extension = {
        stages: { afterRegister: "Named welcome" },
      };\n`,
      "utf-8"
    );

    const ext = await loadBotExtensionFromFile(file);
    expect(ext.stages?.afterRegister).toBe("Named welcome");
  });

  it("loads async factory function export", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "ext-factory.mjs");
    writeFileSync(
      file,
      `export const bot = async () => ({
        registration: { mode: "open" },
        commands: [{ name: "fromfactory", handler: async () => {} }],
      });\n`,
      "utf-8"
    );

    const ext = await loadBotExtensionFromFile(file);
    expect(ext.commands?.[0]?.name).toBe("fromfactory");
  });

  it("throws CONFIG_ERROR when file does not exist", async () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "does-not-exist.mjs");

    await expect(loadBotExtensionFromFile(missing)).rejects.toMatchObject({
      code: "CONFIG_ERROR",
    });
  });

  it("throws VALIDATION_ERROR when exported extension fails validation", async () => {
    const dir = makeTempDir();
    const file = path.join(dir, "ext-invalid.mjs");
    writeFileSync(
      file,
      `export default {
        commands: [{ name: "INVALID COMMAND!", handler: async () => {} }],
      };\n`,
      "utf-8"
    );

    await expect(loadBotExtensionFromFile(file)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
