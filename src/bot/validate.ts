import { createValidationError } from "../core/errors.js";
import { MENU_BUTTON_LABELS } from "../hub/messages.js";
import {
  encodeExtensionCallback,
  EXTENSION_ACTION_ID_PATTERN,
} from "../telegram/callback.js";
import { buildCustomInlineKeyboard } from "./buttons.js";
import type {
  BotActionDefinition,
  BotCommandDefinition,
  BotExtension,
  BotKeyboardConfig,
  BotKeyboardLayoutRow,
  BotMenuButtonDefinition,
  BotStagesConfig,
  BuiltinMenuButtonId,
  StageMessageInput,
} from "./types.js";

const BUILTIN_MENU_BUTTON_IDS: readonly BuiltinMenuButtonId[] = [
  "mute",
  "unmute",
  "status",
  "subscribers",
  "password",
  "leave",
];

const BUILTIN_ID_SET = new Set<string>(BUILTIN_MENU_BUTTON_IDS);
const VALID_REGISTRATION_MODES = new Set<string>(["password", "open"]);
const VALID_ACCESS_LEVELS = new Set<string>([
  "registered",
  "admin",
  "unregistered",
  "any",
]);
const VALID_CONCURRENCY_POLICIES = new Set<string>([
  "cancel-previous",
  "ignore",
  "parallel",
]);
const VALID_STAGE_MODES = new Set<string>(["replace", "before", "after"]);
const VALID_PLACEMENTS = new Set<string>(["top", "bottom"]);
const VALID_VISIBILITY_STRINGS = new Set<string>([
  "all",
  "subscriber",
  "admin",
  "unregistered",
]);
const SLASH_COMMAND_NAME_PATTERN = /^[a-z0-9_]{1,32}$/u;

const isBuiltinMenuButtonId = (value: string): value is BuiltinMenuButtonId =>
  BUILTIN_ID_SET.has(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const validateKeyboardRows = (
  rows: readonly BotKeyboardLayoutRow[],
  contextLabel: string
): void => {
  if (rows.length === 0) {
    throw createValidationError(
      `${contextLabel} must contain at least one row`
    );
  }
  for (const [rowIndex, row] of rows.entries()) {
    if (row.length === 0) {
      throw createValidationError(
        `${contextLabel} row ${String(rowIndex)} must not be empty`
      );
    }
    for (const [btnIndex, item] of row.entries()) {
      const text = typeof item === "string" ? item : item.text;
      if (typeof text !== "string" || text.trim().length === 0) {
        throw createValidationError(
          `${contextLabel} row ${String(rowIndex)} button ${String(btnIndex)} text must be non-empty`
        );
      }
    }
  }
};

export const validateMessagePayload = (
  input: StageMessageInput,
  contextLabel = "message payload"
): void => {
  if (typeof input === "string") {
    if (input.trim().length === 0) {
      throw createValidationError(`${contextLabel} text must be non-empty`);
    }
    return;
  }

  const hasText = input.text !== undefined;
  const hasHtml = input.html !== undefined;

  if (!hasText && !hasHtml) {
    throw createValidationError(
      `${contextLabel} must specify either text or html`
    );
  }
  if (hasText && hasHtml) {
    throw createValidationError(
      `${contextLabel} cannot specify both text and html`
    );
  }
  if (hasText && input.text.trim().length === 0) {
    throw createValidationError(`${contextLabel} text must be non-empty`);
  }
  if (hasHtml && input.html.trim().length === 0) {
    throw createValidationError(`${contextLabel} html must be non-empty`);
  }

  if (input.inlineButtons !== undefined && input.replyKeyboard !== undefined) {
    throw createValidationError(
      `${contextLabel} cannot specify both inlineButtons and replyKeyboard (Telegram supports only one reply_markup per message)`
    );
  }

  if (input.inlineButtons !== undefined) {
    buildCustomInlineKeyboard(input.inlineButtons);
  }

  if (input.replyKeyboard !== undefined && !("remove" in input.replyKeyboard)) {
    validateKeyboardRows(
      input.replyKeyboard.keyboard,
      `${contextLabel}.replyKeyboard`
    );
  }
};

const validateRegistration = (extension: BotExtension): void => {
  const mode = extension.registration?.mode;
  if (mode !== undefined && !VALID_REGISTRATION_MODES.has(mode)) {
    throw createValidationError(
      `Invalid registration.mode "${mode}": expected "password" or "open"`
    );
  }
};

const validateKeyboardAndResolveBuiltins = (
  keyboard: BotKeyboardConfig | undefined
): ReadonlyMap<string, BuiltinMenuButtonId> => {
  const hiddenBuiltins = new Set<BuiltinMenuButtonId>();
  for (const rawId of keyboard?.hideBuiltins ?? []) {
    const id: string = rawId;
    if (!isBuiltinMenuButtonId(id)) {
      throw createValidationError(
        `Invalid keyboard.hideBuiltins entry "${id}": unknown built-in button ID`
      );
    }
    hiddenBuiltins.add(id);
  }

  const effectiveLabels = new Map<BuiltinMenuButtonId, string>(
    BUILTIN_MENU_BUTTON_IDS.map((id) => [id, MENU_BUTTON_LABELS[id]])
  );

  if (keyboard?.builtinLabels !== undefined) {
    for (const [rawId, rawLabel] of Object.entries(keyboard.builtinLabels)) {
      if (rawLabel === undefined) {
        continue;
      }
      if (!isBuiltinMenuButtonId(rawId)) {
        throw createValidationError(
          `Invalid keyboard.builtinLabels key "${rawId}": unknown built-in button ID`
        );
      }
      if (typeof rawLabel !== "string" || rawLabel.trim().length === 0) {
        throw createValidationError(
          `Invalid keyboard.builtinLabels.${rawId}: label must be non-empty`
        );
      }
      effectiveLabels.set(rawId, rawLabel.trim());
    }
  }

  const seenBuiltinLabels = new Map<string, BuiltinMenuButtonId>();
  for (const [id, label] of effectiveLabels) {
    const existing = seenBuiltinLabels.get(label);
    if (existing !== undefined) {
      throw createValidationError(
        `Duplicate built-in button label "${label}" shared by "${existing}" and "${id}"`
      );
    }
    seenBuiltinLabels.set(label, id);
  }

  if (keyboard?.unregisteredKeyboard !== undefined) {
    validateKeyboardRows(
      keyboard.unregisteredKeyboard,
      "keyboard.unregisteredKeyboard"
    );
  }

  const activeBuiltinLabels = new Map<string, BuiltinMenuButtonId>();
  for (const [id, label] of effectiveLabels) {
    if (!hiddenBuiltins.has(id)) {
      activeBuiltinLabels.set(label, id);
    }
  }
  return activeBuiltinLabels;
};

const validateMenuButtons = (
  buttons: readonly BotMenuButtonDefinition[] | undefined,
  activeBuiltinLabels: ReadonlyMap<string, BuiltinMenuButtonId>
): void => {
  if (buttons === undefined) {
    return;
  }

  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();

  for (const [index, btn] of buttons.entries()) {
    const id = btn.id.trim();
    if (id.length === 0) {
      throw createValidationError(
        `menuButtons[${String(index)}].id must be non-empty`
      );
    }
    if (seenIds.has(id)) {
      throw createValidationError(`Duplicate menuButton id "${id}"`);
    }
    seenIds.add(id);

    const label = btn.label.trim();
    if (label.length === 0) {
      throw createValidationError(
        `menuButtons[${String(index)}] ("${id}") label must be non-empty`
      );
    }
    if (seenLabels.has(label)) {
      throw createValidationError(`Duplicate menuButton label "${label}"`);
    }
    const collidingBuiltin = activeBuiltinLabels.get(label);
    if (collidingBuiltin !== undefined) {
      throw createValidationError(
        `menuButton "${id}" label "${label}" collides with built-in button "${collidingBuiltin}"`
      );
    }
    seenLabels.add(label);

    if (
      btn.row !== undefined &&
      (!Number.isSafeInteger(btn.row) || btn.row < 0)
    ) {
      throw createValidationError(
        `Invalid row ${String(btn.row)} on menuButton "${id}": must be a non-negative safe integer`
      );
    }
    if (btn.order !== undefined && !Number.isFinite(btn.order)) {
      throw createValidationError(
        `Invalid order ${String(btn.order)} on menuButton "${id}": must be a finite number`
      );
    }
    if (btn.placement !== undefined && !VALID_PLACEMENTS.has(btn.placement)) {
      throw createValidationError(
        `Invalid placement "${btn.placement}" on menuButton "${id}"`
      );
    }
    if (
      btn.visibility !== undefined &&
      typeof btn.visibility !== "function" &&
      !VALID_VISIBILITY_STRINGS.has(btn.visibility)
    ) {
      throw createValidationError(
        `Invalid visibility "${btn.visibility}" on menuButton "${id}"`
      );
    }
    if (
      btn.concurrency !== undefined &&
      !VALID_CONCURRENCY_POLICIES.has(btn.concurrency)
    ) {
      throw createValidationError(
        `Invalid concurrency "${btn.concurrency}" on menuButton "${id}"`
      );
    }
  }
};

const validateCommands = (
  commands: readonly BotCommandDefinition[] | undefined
): void => {
  if (commands === undefined) {
    return;
  }

  const seenNames = new Set<string>();

  for (const [index, cmd] of commands.entries()) {
    const trimmedName = cmd.name.trim();
    if (!SLASH_COMMAND_NAME_PATTERN.test(trimmedName)) {
      throw createValidationError(
        `Invalid command name "${cmd.name}" at commands[${String(index)}]: must match ${SLASH_COMMAND_NAME_PATTERN.source}`
      );
    }

    const normalized = trimmedName.toLowerCase();
    if (seenNames.has(normalized)) {
      throw createValidationError(`Duplicate command name "${trimmedName}"`);
    }
    seenNames.add(normalized);

    if (
      cmd.showInMenu === true &&
      (cmd.description === undefined || cmd.description.trim().length === 0)
    ) {
      throw createValidationError(
        `Command "${trimmedName}" must provide a non-empty description when showInMenu is true`
      );
    }

    if (cmd.access !== undefined && !VALID_ACCESS_LEVELS.has(cmd.access)) {
      throw createValidationError(
        `Invalid access "${cmd.access}" on command "${trimmedName}"`
      );
    }
    if (
      cmd.concurrency !== undefined &&
      !VALID_CONCURRENCY_POLICIES.has(cmd.concurrency)
    ) {
      throw createValidationError(
        `Invalid concurrency "${cmd.concurrency}" on command "${trimmedName}"`
      );
    }
  }
};

const validateActions = (
  actions: readonly BotActionDefinition[] | undefined
): void => {
  if (actions === undefined) {
    return;
  }

  const seenIds = new Set<string>();

  for (const [index, action] of actions.entries()) {
    if (!EXTENSION_ACTION_ID_PATTERN.test(action.id)) {
      throw createValidationError(
        `Invalid action id "${action.id}" at actions[${String(index)}]: must match ${EXTENSION_ACTION_ID_PATTERN.source}`
      );
    }
    if (seenIds.has(action.id)) {
      throw createValidationError(`Duplicate action id "${action.id}"`);
    }
    seenIds.add(action.id);

    // Enforces base encoded callback <= 64 UTF-8 bytes
    encodeExtensionCallback(action.id);

    if (
      action.access !== undefined &&
      !VALID_ACCESS_LEVELS.has(action.access)
    ) {
      throw createValidationError(
        `Invalid access "${action.access}" on action "${action.id}"`
      );
    }
    if (
      action.concurrency !== undefined &&
      !VALID_CONCURRENCY_POLICIES.has(action.concurrency)
    ) {
      throw createValidationError(
        `Invalid concurrency "${action.concurrency}" on action "${action.id}"`
      );
    }
  }
};

const STAGE_KEYS: readonly (keyof BotStagesConfig)[] = [
  "beforeRegisterPrompt",
  "unregisteredMessage",
  "invalidPassword",
  "passwordLockout",
  "afterRegister",
  "alreadyRegistered",
  "help",
  "leave",
  "removedByAdmin",
  "unknownCommand",
];

const isBotMessagePayload = (value: unknown): value is StageMessageInput =>
  typeof value === "string" ||
  (isRecord(value) &&
    !("mode" in value) &&
    !("message" in value) &&
    !("handler" in value));

const validateSingleStage = (
  stageName: keyof BotStagesConfig,
  hook: unknown
): void => {
  if (hook === undefined || typeof hook === "function") {
    return;
  }
  if (typeof hook === "string") {
    validateMessagePayload(hook, `stages.${stageName}`);
    return;
  }
  if (!isRecord(hook)) {
    throw createValidationError(`Invalid stages.${stageName} configuration`);
  }

  if ("mode" in hook || "message" in hook || "handler" in hook) {
    const modeValue = hook.mode;
    if (
      modeValue !== undefined &&
      (typeof modeValue !== "string" || !VALID_STAGE_MODES.has(modeValue))
    ) {
      const display =
        typeof modeValue === "string" ? modeValue : typeof modeValue;
      throw createValidationError(
        `Invalid stages.${stageName}.mode "${display}": expected "replace", "before", or "after"`
      );
    }
    const msgValue = hook.message;
    if (msgValue !== undefined && typeof msgValue !== "function") {
      if (isBotMessagePayload(msgValue)) {
        validateMessagePayload(msgValue, `stages.${stageName}.message`);
      } else {
        throw createValidationError(
          `Invalid stages.${stageName}.message payload`
        );
      }
    }
    return;
  }

  if (isBotMessagePayload(hook)) {
    validateMessagePayload(hook, `stages.${stageName}`);
  }
};

const validateStages = (stages: BotStagesConfig | undefined): void => {
  if (stages === undefined) {
    return;
  }

  for (const stageName of STAGE_KEYS) {
    validateSingleStage(stageName, stages[stageName]);
  }
};

export const validateBotExtension = (extension: BotExtension): void => {
  validateRegistration(extension);
  const activeBuiltinLabels = validateKeyboardAndResolveBuiltins(
    extension.keyboard
  );
  validateMenuButtons(extension.menuButtons, activeBuiltinLabels);
  validateCommands(extension.commands);
  validateActions(extension.actions);
  validateStages(extension.stages);
};
