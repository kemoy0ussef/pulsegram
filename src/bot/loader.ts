import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { createConfigError } from "../core/errors.js";
import { isBotDefinition, resolveBotExtensionInput } from "./builder.js";
import type { BotExtensionInput } from "./builder.js";
import type { BotExtension } from "./types.js";
import { validateBotExtension } from "./validate.js";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isBotExtensionCandidate = (value: unknown): value is BotExtensionInput =>
  isBotDefinition(value) || isPlainObject(value);

export const loadBotExtensionFromFile = async (
  modulePath: string,
  cwd: string = process.cwd()
): Promise<BotExtension> => {
  const trimmed = modulePath.trim();
  if (trimmed.length === 0) {
    throw createConfigError("Bot extension module path must be non-empty");
  }

  const resolvedPath = path.resolve(cwd, trimmed);
  if (!existsSync(resolvedPath)) {
    throw createConfigError(
      `Bot extension module not found at "${resolvedPath}"`
    );
  }

  let mod: unknown;
  try {
    mod = await import(pathToFileURL(resolvedPath).href);
  } catch (error) {
    throw createConfigError(
      `Failed to load bot extension module "${resolvedPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (!isPlainObject(mod)) {
    throw createConfigError(
      `Bot extension module "${resolvedPath}" did not export a valid module namespace`
    );
  }

  let candidate: unknown = mod.default ?? mod.extension ?? mod.bot;
  if (typeof candidate === "function") {
    try {
      const invoked: unknown = Reflect.apply(candidate, undefined, []);
      candidate = await invoked;
    } catch (error) {
      throw createConfigError(
        `Bot extension factory in "${resolvedPath}" threw an error: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  if (!isBotExtensionCandidate(candidate)) {
    throw createConfigError(
      `Bot extension module "${resolvedPath}" must export a BotExtension object, defineBot() builder, or factory function (default, extension, or bot export)`
    );
  }

  const extension = resolveBotExtensionInput(candidate);
  if (extension === undefined) {
    throw createConfigError(
      `Bot extension module "${resolvedPath}" resolved to an empty extension`
    );
  }

  validateBotExtension(extension);
  return extension;
};
