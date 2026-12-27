import { once } from "node:events";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { resolveBotCopy } from "../../src/bot/copy.js";
import { executeStageHook } from "../../src/bot/stages.js";
import { createTaskRegistry } from "../../src/bot/tasks.js";
import type { BotContext, BotExtension } from "../../src/bot/types.js";
import { createLogger } from "../../src/core/logger.js";
import {
  INPUT_FIELD_PLACEHOLDER,
  OVERSIZE_DOCUMENT_CAPTION,
  START_COMMAND_DESCRIPTION,
  TG_BUTTONS,
  TG_MESSAGES,
  TG_TOASTS,
} from "../../src/hub/messages.js";
import { TelegramClient } from "../../src/telegram/client.js";
import type { TelegramReplyMarkup } from "../../src/telegram/types.js";
import { createMockTelegramServer } from "../helpers/mock-telegram.js";
import type { MockTelegramServer } from "../helpers/mock-telegram.js";

let mockServer: MockTelegramServer;
let telegram: TelegramClient;

beforeAll(async () => {
  mockServer = await createMockTelegramServer();
  telegram = new TelegramClient({
    botToken: mockServer.botToken,
    apiBaseUrl: mockServer.baseUrl,
  });
});

beforeEach(() => {
  mockServer.reset();
});

afterAll(async () => {
  await mockServer.close();
});

const createMinimalCtx = (chatId = 42): BotContext => ({
  chatId,
  user: null,
  receiver: null,
  isRegistered: true,
  isAdmin: false,
  signal: new AbortController().signal,
  locals: {},
  state: {
    get: async () => {
      await Promise.resolve();
    },
    set: async () => {
      await Promise.resolve();
    },
    delete: async () => {
      await Promise.resolve();
      return false;
    },
    getAll: async () => {
      await Promise.resolve();
      return {};
    },
    clear: async () => {
      await Promise.resolve();
      return 0;
    },
  },
  logger: createLogger({ level: "silent" }),
  reply: async () => {
    await Promise.resolve();
    return 1;
  },
  replyHtml: async () => {
    await Promise.resolve();
    return 1;
  },
  replyFile: async () => {
    await Promise.resolve();
    return 1;
  },
  editMessage: async () => {
    await Promise.resolve();
  },
  deleteMessage: async () => {
    await Promise.resolve();
  },
  refreshKeyboard: async () => {
    await Promise.resolve();
    return 1;
  },
  ask: async () => {
    await Promise.resolve();
    return {
      status: "cancelled",
      promptId: "",
      telegramMessageId: null,
      matched: false,
      text: null,
      value: null,
      source: null,
      answerMessageId: null,
      answeredAt: null,
    };
  },
  send: async () => {
    await Promise.resolve();
    throw new Error("unused");
  },
  broadcast: async () => {
    await Promise.resolve();
    throw new Error("unused");
  },
  listReceivers: async () => {
    await Promise.resolve();
    return [];
  },
  removeReceiver: async () => {
    await Promise.resolve();
    throw new Error("unused");
  },
  getStatus: async () => {
    await Promise.resolve();
    throw new Error("unused");
  },
});

describe("resolveBotCopy", () => {
  it("returns exact defaults when no extension copy is provided", () => {
    const copy = resolveBotCopy();
    expect(copy.messages.helpHtml).toBe(TG_MESSAGES.helpHtml);
    expect(copy.buttons.refresh).toBe(TG_BUTTONS.refresh);
    expect(copy.toasts.adminOnly).toBe(TG_TOASTS.adminOnly);
    expect(copy.oversizeDocumentCaption).toBe(OVERSIZE_DOCUMENT_CAPTION);
    expect(copy.startCommandDescription).toBe(START_COMMAND_DESCRIPTION);
    expect(copy.inputFieldPlaceholder).toBe(INPUT_FIELD_PLACEHOLDER);
  });

  it("merges partial copy overrides without mutating defaults and propagates helpHtml", () => {
    const extension: BotExtension = {
      copy: {
        messages: {
          helpHtml: "<b>Custom Help</b>",
          registrationWelcomeHtml: "Welcome custom!",
        },
        buttons: {
          refresh: "Custom Refresh",
        },
        toasts: {
          adminOnly: "Admins only!",
        },
        oversizeDocumentCaption: "Attached as file",
        startCommandDescription: "Start custom bot",
        inputFieldPlaceholder: "Pick an option",
      },
    };

    const copy = resolveBotCopy(extension);
    expect(copy.messages.helpHtml).toBe("<b>Custom Help</b>");
    expect(copy.messages.alreadyRegisteredHtml()).toContain(
      "<b>Custom Help</b>"
    );
    expect(copy.messages.registrationSuccessHtml(123)).toContain(
      "<b>Custom Help</b>"
    );
    expect(copy.messages.registrationWelcomeHtml).toBe("Welcome custom!");
    expect(copy.buttons.refresh).toBe("Custom Refresh");
    expect(copy.buttons.cancelAll).toBe(TG_BUTTONS.cancelAll);
    expect(copy.toasts.adminOnly).toBe("Admins only!");
    expect(copy.oversizeDocumentCaption).toBe("Attached as file");
    expect(copy.startCommandDescription).toBe("Start custom bot");
    expect(copy.inputFieldPlaceholder).toBe("Pick an option");

    // Originals remain untouched
    expect(TG_MESSAGES.helpHtml).not.toBe("<b>Custom Help</b>");
    expect(TG_BUTTONS.refresh).not.toBe("Custom Refresh");
    expect(TG_TOASTS.adminOnly).not.toBe("Admins only!");
  });
});

describe("executeStageHook", () => {
  it("supports replace, before, after, and handler-only defaulting to after", async () => {
    const order: string[] = [];
    const ctx = createMinimalCtx(42);
    const defaultMarkup: TelegramReplyMarkup = { remove_keyboard: true };

    const sendDefault = async (): Promise<void> => {
      await Promise.resolve();
      order.push("default");
    };

    // Replace with array of messages attaches defaultReplyMarkup only to last message
    await executeStageHook({
      extension: undefined,
      hook: () => ["First", "Second"],
      ctx,
      telegram,
      sendDefault,
      defaultReplyMarkup: defaultMarkup,
    });
    expect(order).toEqual([]);
    const sentMsgs = mockServer.calls.filter((c) => c.method === "sendMessage");
    expect(sentMsgs).toHaveLength(2);
    expect(sentMsgs[0]?.body?.reply_markup).toBeUndefined();
    expect(sentMsgs[1]?.body?.reply_markup).toEqual(defaultMarkup);

    // Before mode sends custom message before default, then runs handler
    let sentBeforeDefault = false;
    await executeStageHook({
      extension: undefined,
      hook: {
        mode: "before",
        message: "Before msg",
        handler: () => {
          order.push("before-handler");
        },
      },
      ctx,
      telegram,
      sendDefault: async () => {
        await Promise.resolve();
        sentBeforeDefault = mockServer.calls.some(
          (c) =>
            c.method === "sendMessage" &&
            typeof c.body?.text === "string" &&
            c.body.text.includes("Before msg")
        );
        order.push("default");
      },
    });
    expect(sentBeforeDefault).toBe(true);
    expect(order).toEqual(["default", "before-handler"]);

    // Handler-only object defaults to "after"
    order.length = 0;
    await executeStageHook({
      extension: undefined,
      hook: {
        handler: () => {
          order.push("after-only-handler");
        },
      },
      ctx,
      telegram,
      sendDefault,
    });
    expect(order).toEqual(["default", "after-only-handler"]);
  });

  it("falls back to default when dynamic fn returns null/undefined without explicit replace, and skips default with explicit replace", async () => {
    const calls: string[] = [];
    const ctx = createMinimalCtx(42);
    const sendDefault = async (): Promise<void> => {
      await Promise.resolve();
      calls.push("default");
    };

    await executeStageHook({
      extension: undefined,
      hook: () => null,
      ctx,
      telegram,
      sendDefault,
    });
    expect(calls).toEqual(["default"]);

    calls.length = 0;
    await executeStageHook({
      extension: undefined,
      hook: {
        mode: "replace",
        message: () => {},
      },
      ctx,
      telegram,
      sendDefault,
    });
    expect(calls).toEqual([]);
  });

  it("wraps stage hooks with middleware and routes errors to onError", async () => {
    const events: string[] = [];
    const ctx = createMinimalCtx(42);
    const extension: BotExtension = {
      middleware: [
        async (_c, proceed) => {
          events.push("mw-before");
          await proceed();
          events.push("mw-after");
        },
      ],
      onError: (err) => {
        events.push(
          `error:${err instanceof Error ? err.message : String(err)}`
        );
      },
    };

    await executeStageHook({
      extension,
      hook: {
        handler: () => {
          throw new Error("stage boom");
        },
      },
      ctx,
      telegram,
      sendDefault: async () => {
        await Promise.resolve();
        events.push("default");
      },
    });

    expect(events).toEqual(["mw-before", "default", "error:stage boom"]);
  });
});

describe("BotTaskRegistry.cancelCancellable", () => {
  it("aborts cancellable tasks while leaving parallel tasks intact", async () => {
    const registry = createTaskRegistry(createLogger({ level: "silent" }));
    const signals: Record<string, AbortSignal> = {};
    const resolvers: (() => void)[] = [];

    const hold = async (): Promise<void> => {
      const target = new EventTarget();
      resolvers.push(() => {
        target.dispatchEvent(new Event("done"));
      });
      await once(target, "done");
    };

    registry.launch(100, "cancel-previous", async (sig) => {
      signals.cancellable = sig;
      await hold();
    });
    registry.launch(100, "parallel", async (sig) => {
      signals.parallel = sig;
      await hold();
    });

    expect(registry.activeCount(100)).toBe(2);
    const cancelled = registry.cancelCancellable(100);
    expect(cancelled).toBe(1);
    expect(signals.cancellable?.aborted).toBe(true);
    expect(signals.parallel?.aborted).toBe(false);

    expect(registry.cancelChat(100)).toBe(1);
    expect(signals.parallel?.aborted).toBe(true);

    for (const done of resolvers) {
      done();
    }
    await registry.drainAll(1000);
  });
});
