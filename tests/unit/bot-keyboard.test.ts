import { describe, expect, it } from "vitest";

import {
  buildCustomMainReplyKeyboard,
  buildUnregisteredReplyKeyboard,
  evaluateButtonVisibility,
  isAccessAllowed,
  resolveEffectiveBuiltinLabels,
  resolveMenuButtonMatch,
} from "../../src/bot/keyboard.js";
import type {
  BotExtension,
  BotVisibilityContext,
} from "../../src/bot/types.js";
import {
  INPUT_FIELD_PLACEHOLDER,
  LEGACY_MENU_BUTTON_LABELS,
  MENU_BUTTON_LABELS,
} from "../../src/hub/messages.js";

const makeVisibilityCtx = (
  overrides: Partial<BotVisibilityContext> = {}
): BotVisibilityContext => ({
  chatId: 1001,
  user: { id: 1001, is_bot: false, first_name: "Ali", username: "ali" },
  isRegistered: true,
  isAdmin: false,
  receiver: null,
  state: {
    get: async () => {
      await Promise.resolve();
      return null;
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
  ...overrides,
});

const noopHandler = () => {
  // noop
};

describe("bot keyboard builder & label resolver", () => {
  it("preserves exact default keyboard parity when no extension is configured", async () => {
    const subKb = await buildCustomMainReplyKeyboard(
      undefined,
      makeVisibilityCtx({ isAdmin: false })
    );
    expect(subKb).toEqual({
      keyboard: [
        [
          { text: MENU_BUTTON_LABELS.mute },
          { text: MENU_BUTTON_LABELS.unmute },
        ],
        [{ text: MENU_BUTTON_LABELS.leave }],
      ],
      is_persistent: true,
      resize_keyboard: true,
      input_field_placeholder: INPUT_FIELD_PLACEHOLDER,
    });

    const adminKb = await buildCustomMainReplyKeyboard(
      undefined,
      makeVisibilityCtx({ isAdmin: true })
    );
    expect(adminKb?.keyboard).toEqual([
      [{ text: MENU_BUTTON_LABELS.mute }, { text: MENU_BUTTON_LABELS.unmute }],
      [
        { text: MENU_BUTTON_LABELS.status },
        { text: MENU_BUTTON_LABELS.subscribers },
      ],
      [
        { text: MENU_BUTTON_LABELS.password },
        { text: MENU_BUTTON_LABELS.leave },
      ],
    ]);
  });

  it("hides specified built-in buttons and drops empty rows", async () => {
    const ext: BotExtension = {
      keyboard: {
        hideBuiltins: ["mute", "unmute", "password"],
      },
    };
    const subKb = await buildCustomMainReplyKeyboard(
      ext,
      makeVisibilityCtx({ isAdmin: false })
    );
    expect(subKb?.keyboard).toEqual([[{ text: MENU_BUTTON_LABELS.leave }]]);

    const adminKb = await buildCustomMainReplyKeyboard(
      ext,
      makeVisibilityCtx({ isAdmin: true })
    );
    expect(adminKb?.keyboard).toEqual([
      [
        { text: MENU_BUTTON_LABELS.status },
        { text: MENU_BUTTON_LABELS.subscribers },
      ],
      [{ text: MENU_BUTTON_LABELS.leave }],
    ]);
  });

  it("renames built-in labels and resolves both renamed and legacy labels", async () => {
    const ext: BotExtension = {
      keyboard: {
        builtinLabels: {
          mute: "Pause Alerts",
          leave: "Sign Out",
        },
        inputFieldPlaceholder: "Pick an option...",
      },
    };

    const labels = resolveEffectiveBuiltinLabels(ext);
    expect(labels.mute).toBe("Pause Alerts");
    expect(labels.leave).toBe("Sign Out");
    expect(labels.status).toBe(MENU_BUTTON_LABELS.status);

    const kb = await buildCustomMainReplyKeyboard(ext, makeVisibilityCtx());
    expect(kb?.keyboard).toEqual([
      [{ text: "Pause Alerts" }, { text: MENU_BUTTON_LABELS.unmute }],
      [{ text: "Sign Out" }],
    ]);
    expect(kb?.input_field_placeholder).toBe("Pick an option...");

    expect(resolveMenuButtonMatch("Pause Alerts", ext)).toEqual({
      kind: "builtin",
      builtinId: "mute",
      cmd: "mute",
    });
    expect(resolveMenuButtonMatch("Sign Out", ext)).toEqual({
      kind: "builtin",
      builtinId: "leave",
      cmd: "leave_prompt",
    });
    expect(
      resolveMenuButtonMatch(LEGACY_MENU_BUTTON_LABELS.status, ext)
    ).toEqual({
      kind: "builtin",
      builtinId: "status",
      cmd: "status",
    });
  });

  it("places custom buttons at top/bottom with explicit row, order sorting, and 2-per-row auto-packing", async () => {
    const ext: BotExtension = {
      keyboard: { hideBuiltins: ["mute", "unmute"] },
      menuButtons: [
        {
          id: "top_b",
          label: "Top B",
          placement: "top",
          row: 0,
          order: 2,
          handler: noopHandler,
        },
        {
          id: "top_a",
          label: "Top A",
          placement: "top",
          row: 0,
          order: 1,
          handler: noopHandler,
        },
        {
          id: "bot_3",
          label: "Bot 3",
          order: 3,
          handler: noopHandler,
        },
        {
          id: "bot_1",
          label: "Bot 1",
          order: 1,
          handler: noopHandler,
        },
        {
          id: "bot_2",
          label: "Bot 2",
          order: 2,
          handler: noopHandler,
        },
      ],
    };

    const kb = await buildCustomMainReplyKeyboard(ext, makeVisibilityCtx());
    expect(kb?.keyboard).toEqual([
      [{ text: "Top A" }, { text: "Top B" }],
      [{ text: MENU_BUTTON_LABELS.leave }],
      [{ text: "Bot 1" }, { text: "Bot 2" }],
      [{ text: "Bot 3" }],
    ]);
  });

  it("evaluates static and async visibility predicates accurately", async () => {
    const subCtx = makeVisibilityCtx({ isRegistered: true, isAdmin: false });
    const adminCtx = makeVisibilityCtx({ isRegistered: true, isAdmin: true });
    const unregCtx = makeVisibilityCtx({ isRegistered: false, isAdmin: false });

    expect(await evaluateButtonVisibility("all", unregCtx)).toBe(true);
    expect(await evaluateButtonVisibility("subscriber", subCtx)).toBe(true);
    expect(await evaluateButtonVisibility("subscriber", unregCtx)).toBe(false);
    expect(await evaluateButtonVisibility("admin", subCtx)).toBe(false);
    expect(await evaluateButtonVisibility("admin", adminCtx)).toBe(true);
    expect(await evaluateButtonVisibility("unregistered", unregCtx)).toBe(true);
    expect(await evaluateButtonVisibility("unregistered", subCtx)).toBe(false);
    expect(
      await evaluateButtonVisibility(async (ctx) => {
        await Promise.resolve();
        return ctx.chatId === 1001;
      }, subCtx)
    ).toBe(true);

    expect(
      isAccessAllowed("admin", { isRegistered: true, isAdmin: false }, "any")
    ).toBe(false);
    expect(
      isAccessAllowed("admin", { isRegistered: true, isAdmin: true }, "any")
    ).toBe(true);
    expect(
      isAccessAllowed(
        "unregistered",
        { isRegistered: false, isAdmin: false },
        "registered"
      )
    ).toBe(true);
    expect(
      isAccessAllowed(undefined, { isRegistered: false, isAdmin: false }, "any")
    ).toBe(true);
  });

  it("supports full custom layout override and returns undefined when keyboard is empty", async () => {
    const extWithLayout: BotExtension = {
      keyboard: {
        layout: (_ctx, builtins) => [[builtins.status.label, "Custom Only"]],
      },
    };
    const kb = await buildCustomMainReplyKeyboard(
      extWithLayout,
      makeVisibilityCtx()
    );
    expect(kb?.keyboard).toEqual([
      [{ text: MENU_BUTTON_LABELS.status }, { text: "Custom Only" }],
    ]);

    const emptyExt: BotExtension = {
      keyboard: {
        hideBuiltins: [
          "mute",
          "unmute",
          "status",
          "subscribers",
          "password",
          "leave",
        ],
      },
    };
    expect(
      await buildCustomMainReplyKeyboard(emptyExt, makeVisibilityCtx())
    ).toBeUndefined();

    const emptyLayoutExt: BotExtension = {
      keyboard: {
        layout: () => [],
      },
    };
    expect(
      await buildCustomMainReplyKeyboard(emptyLayoutExt, makeVisibilityCtx())
    ).toBeUndefined();
  });

  it("builds unregistered keyboard combining static rows and unregistered/all custom buttons", async () => {
    const ext: BotExtension = {
      keyboard: {
        unregisteredKeyboard: [["About Us"]],
      },
      menuButtons: [
        {
          id: "help_guest",
          label: "Guest Help",
          placement: "top",
          visibility: "unregistered",
          handler: noopHandler,
        },
        {
          id: "sub_only",
          label: "Sub Only",
          visibility: "subscriber",
          handler: noopHandler,
        },
        {
          id: "all_btn",
          label: "Public Info",
          visibility: "all",
          handler: noopHandler,
        },
      ],
    };

    const unregKb = await buildUnregisteredReplyKeyboard(
      ext,
      makeVisibilityCtx({ isRegistered: false })
    );
    expect(unregKb?.keyboard).toEqual([
      [{ text: "Guest Help" }],
      [{ text: "About Us" }],
      [{ text: "Public Info" }],
    ]);

    expect(
      await buildUnregisteredReplyKeyboard(
        undefined,
        makeVisibilityCtx({ isRegistered: false })
      )
    ).toBeUndefined();
  });

  it("matches custom menu buttons before built-in labels", () => {
    const ext: BotExtension = {
      menuButtons: [
        {
          id: "my_btn",
          label: "My Action",
          handler: noopHandler,
        },
      ],
    };

    const matched = resolveMenuButtonMatch("  My Action  ", ext);
    expect(matched?.kind).toBe("custom");
    if (matched?.kind === "custom") {
      expect(matched.button.id).toBe("my_btn");
    }
    expect(resolveMenuButtonMatch("Unknown", ext)).toBeNull();
  });

  it("does not match hidden built-in button effective or legacy labels", () => {
    const ext: BotExtension = {
      keyboard: {
        hideBuiltins: ["mute", "leave"],
        builtinLabels: {
          mute: "Silence Bot",
        },
      },
    };

    expect(resolveMenuButtonMatch("Silence Bot", ext)).toBeNull();
    expect(resolveMenuButtonMatch("🔕 كتم التنبيهات", ext)).toBeNull();
    expect(resolveMenuButtonMatch("🔕 Mute", ext)).toBeNull();
    expect(resolveMenuButtonMatch("🚪 Leave", ext)).toBeNull();

    const unmuteMatch = resolveMenuButtonMatch("🔔 Unmute", ext);
    expect(unmuteMatch?.kind).toBe("builtin");
    if (unmuteMatch?.kind === "builtin") {
      expect(unmuteMatch.builtinId).toBe("unmute");
    }
  });
});
