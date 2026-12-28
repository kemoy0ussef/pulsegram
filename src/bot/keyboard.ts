import {
  INPUT_FIELD_PLACEHOLDER,
  LEGACY_MENU_BUTTON_LABELS,
  MENU_BUTTON_LABELS,
} from "../hub/messages.js";
import type { KeyboardButton, ReplyKeyboardMarkup } from "../telegram/types.js";
import type {
  BotAccessLevel,
  BotExtension,
  BotKeyboardBuiltinItem,
  BotKeyboardLayoutRow,
  BotMenuButtonDefinition,
  BotVisibilityContext,
  BuiltinMenuButtonId,
  MenuButtonVisibility,
} from "./types.js";

const ALL_BUILTIN_IDS: readonly BuiltinMenuButtonId[] = [
  "mute",
  "unmute",
  "status",
  "subscribers",
  "password",
  "leave",
];

const BUILTIN_ID_TO_CMD: Readonly<Record<BuiltinMenuButtonId, string>> = {
  mute: "mute",
  unmute: "unmute",
  status: "status",
  subscribers: "subscribers",
  password: "password",
  leave: "leave_prompt",
};

const pickLabel = (override: string | undefined, fallback: string): string => {
  const trimmed = override?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : fallback;
};

export const resolveEffectiveBuiltinLabels = (
  extension?: BotExtension
): Readonly<Record<BuiltinMenuButtonId, string>> => {
  const overrides = extension?.keyboard?.builtinLabels;
  return {
    mute: pickLabel(overrides?.mute, MENU_BUTTON_LABELS.mute),
    unmute: pickLabel(overrides?.unmute, MENU_BUTTON_LABELS.unmute),
    status: pickLabel(overrides?.status, MENU_BUTTON_LABELS.status),
    subscribers: pickLabel(
      overrides?.subscribers,
      MENU_BUTTON_LABELS.subscribers
    ),
    password: pickLabel(overrides?.password, MENU_BUTTON_LABELS.password),
    leave: pickLabel(overrides?.leave, MENU_BUTTON_LABELS.leave),
  };
};

export const isAccessAllowed = (
  access: BotAccessLevel | undefined,
  state: { readonly isRegistered: boolean; readonly isAdmin: boolean },
  defaultAccess: BotAccessLevel
): boolean => {
  const effective = access ?? defaultAccess;
  switch (effective) {
    case "any": {
      return true;
    }
    case "registered": {
      return state.isRegistered;
    }
    case "admin": {
      return state.isRegistered && state.isAdmin;
    }
    case "unregistered": {
      return !state.isRegistered;
    }
    default: {
      return false;
    }
  }
};

export const evaluateButtonVisibility = async (
  visibility: MenuButtonVisibility | undefined,
  ctx: BotVisibilityContext
): Promise<boolean> => {
  const effective = visibility ?? "subscriber";
  if (typeof effective === "function") {
    return await effective(ctx);
  }
  switch (effective) {
    case "all": {
      return true;
    }
    case "subscriber": {
      return ctx.isRegistered;
    }
    case "admin": {
      return ctx.isRegistered && ctx.isAdmin;
    }
    case "unregistered": {
      return !ctx.isRegistered;
    }
    default: {
      return false;
    }
  }
};

const normalizeLayoutRows = (
  rows: readonly BotKeyboardLayoutRow[]
): KeyboardButton[][] => {
  const normalized: KeyboardButton[][] = [];
  for (const row of rows) {
    const buttons: KeyboardButton[] = [];
    for (const item of row) {
      const text = (typeof item === "string" ? item : item.text).trim();
      if (text.length > 0) {
        buttons.push({ text });
      }
    }
    if (buttons.length > 0) {
      normalized.push(buttons);
    }
  }
  return normalized;
};

interface IndexedButton {
  readonly button: BotMenuButtonDefinition;
  readonly index: number;
}

const compareButtons = (a: IndexedButton, b: IndexedButton): number => {
  const orderA = a.button.order ?? 0;
  const orderB = b.button.order ?? 0;
  if (orderA !== orderB) {
    return orderA - orderB;
  }
  return a.index - b.index;
};

const packCustomButtons = (
  items: readonly IndexedButton[]
): KeyboardButton[][] => {
  const explicitByRow = new Map<number, IndexedButton[]>();
  const autoPack: IndexedButton[] = [];

  for (const item of items) {
    if (item.button.row === undefined) {
      autoPack.push(item);
    } else {
      const existing = explicitByRow.get(item.button.row);
      if (existing === undefined) {
        explicitByRow.set(item.button.row, [item]);
      } else {
        existing.push(item);
      }
    }
  }

  const rows: KeyboardButton[][] = [];

  const sortedRowKeys = [...explicitByRow.keys()].toSorted((a, b) => a - b);
  for (const rowKey of sortedRowKeys) {
    const group = explicitByRow.get(rowKey);
    if (group !== undefined && group.length > 0) {
      const sorted = group.toSorted(compareButtons);
      rows.push(sorted.map((entry) => ({ text: entry.button.label.trim() })));
    }
  }

  const sortedAuto = autoPack.toSorted(compareButtons);
  for (let i = 0; i < sortedAuto.length; i += 2) {
    const slice = sortedAuto.slice(i, i + 2);
    rows.push(slice.map((entry) => ({ text: entry.button.label.trim() })));
  }

  return rows;
};

const getVisibleCustomButtonRows = async (
  extension: BotExtension,
  visibilityCtx: BotVisibilityContext
): Promise<{
  readonly topRows: KeyboardButton[][];
  readonly bottomRows: KeyboardButton[][];
}> => {
  const buttons = extension.menuButtons ?? [];
  if (buttons.length === 0) {
    return { topRows: [], bottomRows: [] };
  }

  const visibilityResults = await Promise.all(
    buttons.map(
      async (btn) =>
        await evaluateButtonVisibility(btn.visibility, visibilityCtx)
    )
  );

  const topItems: IndexedButton[] = [];
  const bottomItems: IndexedButton[] = [];

  for (const [index, button] of buttons.entries()) {
    if (visibilityResults[index] !== true) {
      continue;
    }
    const entry: IndexedButton = { button, index };
    if (button.placement === "top") {
      topItems.push(entry);
    } else {
      bottomItems.push(entry);
    }
  }

  return {
    topRows: packCustomButtons(topItems),
    bottomRows: packCustomButtons(bottomItems),
  };
};

const buildDefaultBuiltinRows = (
  isAdmin: boolean,
  effectiveLabels: Readonly<Record<BuiltinMenuButtonId, string>>,
  hiddenSet: ReadonlySet<BuiltinMenuButtonId>
): KeyboardButton[][] => {
  const template: readonly (readonly BuiltinMenuButtonId[])[] = isAdmin
    ? [
        ["mute", "unmute"],
        ["status", "subscribers"],
        ["password", "leave"],
      ]
    : [["mute", "unmute"], ["leave"]];

  const rows: KeyboardButton[][] = [];
  for (const row of template) {
    const visibleButtons = row
      .filter((id) => !hiddenSet.has(id))
      .map((id) => ({ text: effectiveLabels[id] }));
    if (visibleButtons.length > 0) {
      rows.push(visibleButtons);
    }
  }
  return rows;
};

const resolvePlaceholder = (extension?: BotExtension): string =>
  extension?.keyboard?.inputFieldPlaceholder ??
  extension?.copy?.inputFieldPlaceholder ??
  INPUT_FIELD_PLACEHOLDER;

const buildReplyMarkupOrUndefined = (
  keyboard: KeyboardButton[][],
  placeholder: string
): ReplyKeyboardMarkup | undefined => {
  if (keyboard.length === 0) {
    return undefined;
  }
  return {
    keyboard,
    is_persistent: true,
    resize_keyboard: true,
    input_field_placeholder: placeholder,
  };
};

export const buildCustomMainReplyKeyboard = async (
  extension: BotExtension | undefined,
  visibilityCtx: BotVisibilityContext
): Promise<ReplyKeyboardMarkup | undefined> => {
  const effectiveLabels = resolveEffectiveBuiltinLabels(extension);
  const placeholder = resolvePlaceholder(extension);

  if (extension === undefined) {
    const defaultRows = buildDefaultBuiltinRows(
      visibilityCtx.isAdmin,
      effectiveLabels,
      new Set()
    );
    return buildReplyMarkupOrUndefined(defaultRows, placeholder);
  }

  if (extension.keyboard?.layout !== undefined) {
    const builtinsMap: Readonly<
      Record<BuiltinMenuButtonId, BotKeyboardBuiltinItem>
    > = {
      mute: { id: "mute", label: effectiveLabels.mute },
      unmute: { id: "unmute", label: effectiveLabels.unmute },
      status: { id: "status", label: effectiveLabels.status },
      subscribers: { id: "subscribers", label: effectiveLabels.subscribers },
      password: { id: "password", label: effectiveLabels.password },
      leave: { id: "leave", label: effectiveLabels.leave },
    };
    const customRows = await extension.keyboard.layout(
      visibilityCtx,
      builtinsMap
    );
    return buildReplyMarkupOrUndefined(
      normalizeLayoutRows(customRows),
      placeholder
    );
  }

  const hiddenSet = new Set<BuiltinMenuButtonId>(
    extension.keyboard?.hideBuiltins
  );
  const builtinRows = buildDefaultBuiltinRows(
    visibilityCtx.isAdmin,
    effectiveLabels,
    hiddenSet
  );
  const { topRows, bottomRows } = await getVisibleCustomButtonRows(
    extension,
    visibilityCtx
  );

  return buildReplyMarkupOrUndefined(
    [...topRows, ...builtinRows, ...bottomRows],
    placeholder
  );
};

export const buildUnregisteredReplyKeyboard = async (
  extension: BotExtension | undefined,
  visibilityCtx: BotVisibilityContext
): Promise<ReplyKeyboardMarkup | undefined> => {
  if (extension === undefined) {
    return undefined;
  }

  const placeholder = resolvePlaceholder(extension);
  const staticRows =
    extension.keyboard?.unregisteredKeyboard === undefined
      ? []
      : normalizeLayoutRows(extension.keyboard.unregisteredKeyboard);
  const { topRows, bottomRows } = await getVisibleCustomButtonRows(
    extension,
    visibilityCtx
  );

  return buildReplyMarkupOrUndefined(
    [...topRows, ...staticRows, ...bottomRows],
    placeholder
  );
};

export type MenuButtonMatch =
  | { readonly kind: "custom"; readonly button: BotMenuButtonDefinition }
  | {
      readonly kind: "builtin";
      readonly builtinId: BuiltinMenuButtonId;
      readonly cmd: string;
    };

export const resolveMenuButtonMatch = (
  text: string,
  extension?: BotExtension
): MenuButtonMatch | null => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }

  for (const button of extension?.menuButtons ?? []) {
    if (button.label.trim() === trimmed) {
      return { kind: "custom", button };
    }
  }

  const hiddenBuiltins = new Set<BuiltinMenuButtonId>(
    extension?.keyboard?.hideBuiltins
  );
  const effectiveLabels = resolveEffectiveBuiltinLabels(extension);
  for (const builtinId of ALL_BUILTIN_IDS) {
    if (hiddenBuiltins.has(builtinId)) {
      continue;
    }
    if (effectiveLabels[builtinId] === trimmed) {
      return {
        kind: "builtin",
        builtinId,
        cmd: BUILTIN_ID_TO_CMD[builtinId],
      };
    }
  }

  for (const builtinId of ALL_BUILTIN_IDS) {
    if (hiddenBuiltins.has(builtinId)) {
      continue;
    }
    if (LEGACY_MENU_BUTTON_LABELS[builtinId] === trimmed) {
      return {
        kind: "builtin",
        builtinId,
        cmd: BUILTIN_ID_TO_CMD[builtinId],
      };
    }
  }

  return null;
};
