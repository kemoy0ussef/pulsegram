import { describe, expect, it } from "vitest";

import { inlineButton } from "../../src/bot/buttons.js";
import type { BotExtension } from "../../src/bot/types.js";
import {
  validateBotExtension,
  validateMessagePayload,
} from "../../src/bot/validate.js";
import { PulsegramError } from "../../src/core/errors.js";
import { MENU_BUTTON_LABELS } from "../../src/hub/messages.js";

const noop = (): void => {
  // no-op handler for validation tests
};

const validateRawExtension = (raw: unknown): void => {
  Reflect.apply(validateBotExtension, undefined, [raw]);
};

describe("validateMessagePayload", () => {
  it("accepts valid strings and BotMessagePayload objects", () => {
    expect(() => {
      validateMessagePayload("Hello!");
    }).not.toThrow();
    expect(() => {
      validateMessagePayload({ text: "Plain text" });
    }).not.toThrow();
    expect(() => {
      validateMessagePayload({
        html: "<b>Bold</b>",
        inlineButtons: [[inlineButton.action("Go", "go", "1")]],
        silent: true,
      });
    }).not.toThrow();
    expect(() => {
      validateMessagePayload({
        text: "Clear keyboard",
        replyKeyboard: { remove: true },
      });
    }).not.toThrow();
    expect(() => {
      validateMessagePayload({
        text: "Pick one",
        replyKeyboard: {
          keyboard: [[{ text: "Option A" }]],
          resize_keyboard: true,
        },
      });
    }).not.toThrow();
  });

  it("rejects empty strings, neither/both text & html, invalid inlineButtons, and empty replyKeyboard", () => {
    expect(() => {
      validateMessagePayload("");
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload("   ");
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({});
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({ text: "a", html: "<b>a</b>" });
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({ text: "   " });
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({ html: "   " });
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({ text: "ok", inlineButtons: [] });
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({
        text: "ok",
        replyKeyboard: { keyboard: [] },
      });
    }).toThrow(PulsegramError);
    expect(() => {
      validateMessagePayload({
        text: "conflict",
        inlineButtons: [[inlineButton.action("Go", "go")]],
        replyKeyboard: { remove: true },
      });
    }).toThrow(PulsegramError);
  });
});

describe("validateBotExtension", () => {
  it("accepts a complete valid BotExtension", () => {
    const ext: BotExtension = {
      registration: { mode: "open" },
      keyboard: {
        hideBuiltins: ["password"],
        builtinLabels: {
          mute: "Silence",
          leave: "Sign Out",
        },
        inputFieldPlaceholder: "Choose an option",
        unregisteredKeyboard: [["Start"], [{ text: "Help" }]],
      },
      menuButtons: [
        {
          id: "dashboard",
          label: "Dashboard",
          visibility: "all",
          placement: "top",
          concurrency: "cancel-previous",
          handler: noop,
        },
        {
          // Allowed because built-in "password" is hidden
          id: "custom_pwd",
          label: MENU_BUTTON_LABELS.password,
          visibility: () => true,
          placement: "bottom",
          concurrency: "parallel",
          handler: noop,
        },
      ],
      commands: [
        {
          name: "profile",
          description: "Show your profile",
          access: "registered",
          showInMenu: true,
          concurrency: "ignore",
          handler: noop,
        },
        {
          name: "debug_info",
          access: "admin",
          showInMenu: false,
          handler: noop,
        },
      ],
      actions: [
        {
          id: "pick_item",
          access: "any",
          concurrency: "cancel-previous",
          handler: noop,
        },
      ],
      stages: {
        beforeRegisterPrompt: "Welcome! Please enter your code.",
        afterRegister: {
          mode: "after",
          message: {
            html: "<b>Ready!</b>",
            inlineButtons: [[inlineButton.url("Site", "https://example.com")]],
          },
        },
        help: () => "Dynamic help",
        leave: { mode: "replace", handler: noop },
        unknownCommand: async () => {
          await Promise.resolve();
        },
      },
    };

    expect(() => {
      validateBotExtension(ext);
    }).not.toThrow();
  });

  it("rejects invalid registration.mode", () => {
    expect(() => {
      validateRawExtension({ registration: { mode: "invite" } });
    }).toThrow(PulsegramError);
  });

  it("rejects invalid keyboard.hideBuiltins, builtinLabels, and unregisteredKeyboard", () => {
    expect(() => {
      validateRawExtension({ keyboard: { hideBuiltins: ["nonexistent"] } });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        keyboard: {
          builtinLabels: { nonexistent: "Label" },
        },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        keyboard: { builtinLabels: { mute: "   " } },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        keyboard: { builtinLabels: { mute: "Same", unmute: "Same" } },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        keyboard: { unregisteredKeyboard: [] },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        keyboard: { unregisteredKeyboard: [[]] },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        keyboard: { unregisteredKeyboard: [["   "]] },
      });
    }).toThrow(PulsegramError);
  });

  it("rejects invalid menuButtons (empty/duplicate id or label, built-in collision, invalid options)", () => {
    expect(() => {
      validateBotExtension({
        menuButtons: [{ id: "  ", label: "A", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [
          { id: "dup", label: "A", handler: noop },
          { id: "dup", label: "B", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [{ id: "a", label: "  ", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [
          { id: "a", label: "Same", handler: noop },
          { id: "b", label: "Same", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    // Collides with default built-in label
    expect(() => {
      validateBotExtension({
        menuButtons: [
          { id: "a", label: MENU_BUTTON_LABELS.mute, handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    // Collides with overridden built-in label
    expect(() => {
      validateBotExtension({
        keyboard: { builtinLabels: { mute: "Quiet" } },
        menuButtons: [{ id: "a", label: "Quiet", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        menuButtons: [
          { id: "a", label: "A", placement: "middle", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        menuButtons: [
          { id: "a", label: "A", visibility: "nobody", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        menuButtons: [
          { id: "a", label: "A", concurrency: "queue", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [{ id: "a", label: "A", row: -1, handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [{ id: "a", label: "A", row: 1.5, handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [
          { id: "a", label: "A", order: Number.NaN, handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        menuButtons: [
          {
            id: "a",
            label: "A",
            order: Number.POSITIVE_INFINITY,
            handler: noop,
          },
        ],
      });
    }).toThrow(PulsegramError);
  });

  it("rejects invalid commands (bad name, duplicates, missing menu description, invalid access/concurrency)", () => {
    expect(() => {
      validateBotExtension({
        commands: [{ name: "BadName", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        commands: [{ name: "has-dash", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        commands: [{ name: "a".repeat(33), handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        commands: [
          { name: "info", handler: noop },
          { name: "info", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        commands: [{ name: "info", showInMenu: true, handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        commands: [
          {
            name: "info",
            showInMenu: true,
            description: "   ",
            handler: noop,
          },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        commands: [{ name: "info", access: "owner", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        commands: [{ name: "info", concurrency: "drop", handler: noop }],
      });
    }).toThrow(PulsegramError);
  });

  it("rejects invalid actions (bad id, duplicates, invalid access/concurrency)", () => {
    expect(() => {
      validateBotExtension({
        actions: [{ id: "bad:id", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        actions: [{ id: "a".repeat(33), handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        actions: [
          { id: "dup_act", handler: noop },
          { id: "dup_act", handler: noop },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        actions: [{ id: "act", access: "guest", handler: noop }],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        actions: [{ id: "act", concurrency: "serial", handler: noop }],
      });
    }).toThrow(PulsegramError);
  });

  it("rejects invalid stage configs (invalid mode or invalid static message payload)", () => {
    expect(() => {
      validateRawExtension({
        stages: {
          help: { mode: "override", message: "Hi" },
        },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        stages: {
          help: { text: "a", html: "<b>a</b>" },
        },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        stages: {
          help: {},
        },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateBotExtension({
        stages: {
          afterRegister: {
            mode: "after",
            message: { text: "ok", inlineButtons: [] },
          },
        },
      });
    }).toThrow(PulsegramError);
  });

  it("rejects showInMenu command descriptions exceeding 256 chars, mixed stage hook+payload objects, and non-function runtime handlers", () => {
    expect(() => {
      validateBotExtension({
        commands: [
          {
            name: "longdesc",
            showInMenu: true,
            description: "x".repeat(257),
            handler: noop,
          },
        ],
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        stages: {
          help: {
            mode: "after",
            text: "Mixed payload key",
          },
        },
      });
    }).toThrow(PulsegramError);

    expect(() => {
      validateRawExtension({
        stages: {
          help: {
            handler: "not-a-fn",
          },
        },
      });
    }).toThrow(PulsegramError);

    const invalidHandlerExtensions: readonly unknown[] = [
      { menuButtons: [{ id: "b1", label: "Btn", handler: "nope" }] },
      { commands: [{ name: "cmd1", handler: 123 }] },
      { actions: [{ id: "act1", handler: null }] },
      { registration: { beforeRegister: "nope" } },
      { registration: { beforeFinalizeRegister: 42 } },
      { keyboard: { layout: "nope" } },
      { middleware: [noop, "nope"] },
      { onMessage: "nope" },
      { onError: {} },
    ];

    for (const raw of invalidHandlerExtensions) {
      expect(() => {
        validateRawExtension(raw);
      }).toThrow(PulsegramError);
    }
  });
});
