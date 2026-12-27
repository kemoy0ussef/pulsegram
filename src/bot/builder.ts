import { resolveConfig } from "../core/config.js";
import { createValidationError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { PulsegramConfigInput } from "../core/types.js";
import type { HubDaemon } from "../hub/server.js";
import { createClient } from "../sdk/client.js";
import type { PulsegramClient } from "../sdk/types.js";
import type { ConnectBotOptions, ConnectedBot } from "./remote-client.js";
import type {
  BotActionDefinition,
  BotCommandDefinition,
  BotCopyOverrides,
  BotErrorHandler,
  BotExtension,
  BotKeyboardConfig,
  BotMenuButtonDefinition,
  BotMessageContext,
  BotMiddleware,
  BotRegistrationConfig,
  BotStagesConfig,
  BuiltinMenuButtonId,
} from "./types.js";
import { validateBotExtension } from "./validate.js";

export interface BotDefinition {
  readonly menuButton: (def: BotMenuButtonDefinition) => this;
  readonly command: ((def: BotCommandDefinition) => this) &
    ((name: string, handler: BotCommandDefinition["handler"]) => this) &
    ((
      name: string,
      options: Omit<BotCommandDefinition, "name" | "handler">,
      handler: BotCommandDefinition["handler"]
    ) => this);
  readonly action: ((def: BotActionDefinition) => this) &
    ((id: string, handler: BotActionDefinition["handler"]) => this) &
    ((
      id: string,
      options: Omit<BotActionDefinition, "id" | "handler">,
      handler: BotActionDefinition["handler"]
    ) => this);
  readonly stage: <K extends keyof BotStagesConfig>(
    stage: K,
    hook: NonNullable<BotStagesConfig[K]>
  ) => this;
  readonly keyboard: (config: BotKeyboardConfig) => this;
  readonly registration: (config: BotRegistrationConfig) => this;
  readonly copy: (overrides: BotCopyOverrides) => this;
  readonly use: (middleware: BotMiddleware) => this;
  readonly onMessage: (handler: (ctx: BotMessageContext) => unknown) => this;
  readonly onError: (handler: BotErrorHandler) => this;
  readonly toExtension: () => BotExtension;
}

export type BotExtensionInput = BotExtension | BotDefinition;

export const isBotDefinition = (value: unknown): value is BotDefinition =>
  typeof value === "object" &&
  value !== null &&
  "toExtension" in value &&
  typeof value.toExtension === "function";

export const resolveBotExtensionInput = (
  input: BotExtensionInput | undefined
): BotExtension | undefined => {
  if (input === undefined) {
    return undefined;
  }
  if (isBotDefinition(input)) {
    return input.toExtension();
  }
  return input;
};

type MutableBotStages = {
  -readonly [K in keyof BotStagesConfig]?: BotStagesConfig[K];
};

interface MutableBotState {
  registration: BotRegistrationConfig | undefined;
  keyboard: BotKeyboardConfig | undefined;
  menuButtons: BotMenuButtonDefinition[];
  commands: BotCommandDefinition[];
  actions: BotActionDefinition[];
  stages: MutableBotStages;
  copy: BotCopyOverrides | undefined;
  middleware: BotMiddleware[];
  onMessage: ((ctx: BotMessageContext) => unknown) | undefined;
  onError: BotErrorHandler | undefined;
}

const cloneKeyboardConfig = (
  kb: BotKeyboardConfig | undefined
): BotKeyboardConfig | undefined => {
  if (kb === undefined) {
    return undefined;
  }
  return {
    ...kb,
    hideBuiltins:
      kb.hideBuiltins === undefined ? undefined : [...kb.hideBuiltins],
    builtinLabels:
      kb.builtinLabels === undefined ? undefined : { ...kb.builtinLabels },
    unregisteredKeyboard:
      kb.unregisteredKeyboard === undefined
        ? undefined
        : kb.unregisteredKeyboard.map((row) => [...row]),
  };
};

const mergeKeyboardConfig = (
  existing: BotKeyboardConfig | undefined,
  incoming: BotKeyboardConfig
): BotKeyboardConfig => {
  const mergedHide =
    existing?.hideBuiltins !== undefined || incoming.hideBuiltins !== undefined
      ? [
          ...new Set<BuiltinMenuButtonId>([
            ...(existing?.hideBuiltins ?? []),
            ...(incoming.hideBuiltins ?? []),
          ]),
        ]
      : undefined;

  const mergedLabels =
    existing?.builtinLabels !== undefined ||
    incoming.builtinLabels !== undefined
      ? {
          ...existing?.builtinLabels,
          ...incoming.builtinLabels,
        }
      : undefined;

  const unregisteredKeyboard =
    incoming.unregisteredKeyboard === undefined
      ? existing?.unregisteredKeyboard?.map((row) => [...row])
      : incoming.unregisteredKeyboard.map((row) => [...row]);

  return {
    ...existing,
    ...incoming,
    hideBuiltins: mergedHide,
    builtinLabels: mergedLabels,
    unregisteredKeyboard,
  };
};

const cloneCopyOverrides = (
  copy: BotCopyOverrides | undefined
): BotCopyOverrides | undefined => {
  if (copy === undefined) {
    return undefined;
  }
  return {
    ...copy,
    buttons: copy.buttons === undefined ? undefined : { ...copy.buttons },
    toasts: copy.toasts === undefined ? undefined : { ...copy.toasts },
    messages: copy.messages === undefined ? undefined : { ...copy.messages },
  };
};

const mergeCopyOverrides = (
  existing: BotCopyOverrides | undefined,
  incoming: BotCopyOverrides
): BotCopyOverrides => ({
  ...existing,
  ...incoming,
  buttons:
    existing?.buttons !== undefined || incoming.buttons !== undefined
      ? { ...existing?.buttons, ...incoming.buttons }
      : undefined,
  toasts:
    existing?.toasts !== undefined || incoming.toasts !== undefined
      ? { ...existing?.toasts, ...incoming.toasts }
      : undefined,
  messages:
    existing?.messages !== undefined || incoming.messages !== undefined
      ? { ...existing?.messages, ...incoming.messages }
      : undefined,
});

const createInitialState = (initial?: BotExtensionInput): MutableBotState => {
  const seed = resolveBotExtensionInput(initial);
  const stages: MutableBotStages =
    seed?.stages === undefined ? {} : { ...seed.stages };
  return {
    registration:
      seed?.registration === undefined ? undefined : { ...seed.registration },
    keyboard: cloneKeyboardConfig(seed?.keyboard),
    menuButtons: seed?.menuButtons === undefined ? [] : [...seed.menuButtons],
    commands: seed?.commands === undefined ? [] : [...seed.commands],
    actions: seed?.actions === undefined ? [] : [...seed.actions],
    stages,
    copy: cloneCopyOverrides(seed?.copy),
    middleware: seed?.middleware === undefined ? [] : [...seed.middleware],
    onMessage: seed?.onMessage,
    onError: seed?.onError,
  };
};

const buildStagesSnapshot = (
  stages: MutableBotStages
): BotStagesConfig | undefined => {
  const hasAny = Object.values(stages).some((value) => value !== undefined);
  if (!hasAny) {
    return undefined;
  }
  return { ...stages };
};

const buildExtensionSnapshot = (state: MutableBotState): BotExtension => {
  const ext: BotExtension = {
    registration:
      state.registration === undefined ? undefined : { ...state.registration },
    keyboard: cloneKeyboardConfig(state.keyboard),
    menuButtons:
      state.menuButtons.length > 0 ? [...state.menuButtons] : undefined,
    commands: state.commands.length > 0 ? [...state.commands] : undefined,
    actions: state.actions.length > 0 ? [...state.actions] : undefined,
    stages: buildStagesSnapshot(state.stages),
    copy: cloneCopyOverrides(state.copy),
    middleware: state.middleware.length > 0 ? [...state.middleware] : undefined,
    onMessage: state.onMessage,
    onError: state.onError,
  };
  validateBotExtension(ext);
  return ext;
};

const normalizeCommandArg = (
  first: BotCommandDefinition | string,
  second?:
    | BotCommandDefinition["handler"]
    | Omit<BotCommandDefinition, "name" | "handler">,
  third?: BotCommandDefinition["handler"]
): BotCommandDefinition => {
  if (typeof first !== "string") {
    return { ...first };
  }
  if (typeof second === "function") {
    return { name: first, handler: second };
  }
  if (second !== undefined && typeof third === "function") {
    return { ...second, name: first, handler: third };
  }
  throw createValidationError(
    `Invalid command("${first}") arguments: handler function is required`
  );
};

const normalizeActionArg = (
  first: BotActionDefinition | string,
  second?:
    | BotActionDefinition["handler"]
    | Omit<BotActionDefinition, "id" | "handler">,
  third?: BotActionDefinition["handler"]
): BotActionDefinition => {
  if (typeof first !== "string") {
    return { ...first };
  }
  if (typeof second === "function") {
    return { id: first, handler: second };
  }
  if (second !== undefined && typeof third === "function") {
    return { ...second, id: first, handler: third };
  }
  throw createValidationError(
    `Invalid action("${first}") arguments: handler function is required`
  );
};

const createDefinitionInternal = (
  initial?: BotExtensionInput,
  assertMutable?: () => void
): BotDefinition => {
  const state = createInitialState(initial);
  const checkMutable = (): void => {
    assertMutable?.();
  };

  const def: BotDefinition = {
    menuButton(buttonDef: BotMenuButtonDefinition) {
      checkMutable();
      state.menuButtons.push({ ...buttonDef });
      return this;
    },
    command(
      first: BotCommandDefinition | string,
      second?:
        | BotCommandDefinition["handler"]
        | Omit<BotCommandDefinition, "name" | "handler">,
      third?: BotCommandDefinition["handler"]
    ) {
      checkMutable();
      state.commands.push(normalizeCommandArg(first, second, third));
      return this;
    },
    action(
      first: BotActionDefinition | string,
      second?:
        | BotActionDefinition["handler"]
        | Omit<BotActionDefinition, "id" | "handler">,
      third?: BotActionDefinition["handler"]
    ) {
      checkMutable();
      state.actions.push(normalizeActionArg(first, second, third));
      return this;
    },
    stage<K extends keyof BotStagesConfig>(
      stageName: K,
      hook: NonNullable<BotStagesConfig[K]>
    ) {
      checkMutable();
      state.stages[stageName] = hook;
      return this;
    },
    keyboard(config: BotKeyboardConfig) {
      checkMutable();
      state.keyboard = mergeKeyboardConfig(state.keyboard, config);
      return this;
    },
    registration(config: BotRegistrationConfig) {
      checkMutable();
      state.registration = { ...state.registration, ...config };
      return this;
    },
    copy(overrides: BotCopyOverrides) {
      checkMutable();
      state.copy = mergeCopyOverrides(state.copy, overrides);
      return this;
    },
    use(middleware: BotMiddleware) {
      checkMutable();
      state.middleware.push(middleware);
      return this;
    },
    onMessage(handler: (ctx: BotMessageContext) => unknown) {
      checkMutable();
      state.onMessage = handler;
      return this;
    },
    onError(handler: BotErrorHandler) {
      checkMutable();
      state.onError = handler;
      return this;
    },
    toExtension: (): BotExtension => buildExtensionSnapshot(state),
  };

  return def;
};

export const defineBot = (initial?: BotExtensionInput): BotDefinition =>
  createDefinitionInternal(initial);

export interface CreateBotOptions extends PulsegramConfigInput {
  readonly extension?: BotExtensionInput | undefined;
  readonly registration?: BotRegistrationConfig | undefined;
  readonly keyboard?: BotKeyboardConfig | undefined;
  readonly menuButtons?: readonly BotMenuButtonDefinition[] | undefined;
  readonly commands?: readonly BotCommandDefinition[] | undefined;
  readonly actions?: readonly BotActionDefinition[] | undefined;
  readonly stages?: BotStagesConfig | undefined;
  readonly copy?: BotCopyOverrides | undefined;
  readonly middleware?: readonly BotMiddleware[] | undefined;
  readonly onMessage?: ((ctx: BotMessageContext) => unknown) | undefined;
  readonly onError?: BotErrorHandler | undefined;
  readonly defaultSource?: string | undefined;
  readonly logger?: Logger | undefined;
}

export interface StartBotOptions {
  readonly listenPort?: number | undefined;
  readonly pollTimeoutSeconds?: number | undefined;
  readonly sweeperIntervalMs?: number | undefined;
  readonly sseHeartbeatMs?: number | undefined;
  readonly passwordEntryTtlMs?: number | undefined;
  readonly startPoller?: boolean | undefined;
}

export interface RunningBot {
  readonly daemon: HubDaemon;
  readonly client: PulsegramClient;
  readonly hubUrl: string;
  readonly hubSecret: string;
  readonly closed: Promise<void>;
  readonly stop: () => Promise<void>;
}

export interface PulsegramBot extends BotDefinition {
  readonly start: (options?: StartBotOptions) => Promise<RunningBot>;
  readonly connect: (options?: ConnectBotOptions) => Promise<ConnectedBot>;
}

const applyStagesToBuilder = (
  builder: BotDefinition,
  stages: BotStagesConfig
): void => {
  if (stages.beforeRegisterPrompt !== undefined) {
    builder.stage("beforeRegisterPrompt", stages.beforeRegisterPrompt);
  }
  if (stages.unregisteredMessage !== undefined) {
    builder.stage("unregisteredMessage", stages.unregisteredMessage);
  }
  if (stages.invalidPassword !== undefined) {
    builder.stage("invalidPassword", stages.invalidPassword);
  }
  if (stages.passwordLockout !== undefined) {
    builder.stage("passwordLockout", stages.passwordLockout);
  }
  if (stages.afterRegister !== undefined) {
    builder.stage("afterRegister", stages.afterRegister);
  }
  if (stages.alreadyRegistered !== undefined) {
    builder.stage("alreadyRegistered", stages.alreadyRegistered);
  }
  if (stages.help !== undefined) {
    builder.stage("help", stages.help);
  }
  if (stages.leave !== undefined) {
    builder.stage("leave", stages.leave);
  }
  if (stages.removedByAdmin !== undefined) {
    builder.stage("removedByAdmin", stages.removedByAdmin);
  }
  if (stages.unknownCommand !== undefined) {
    builder.stage("unknownCommand", stages.unknownCommand);
  }
};

const applyOptionsToBuilder = (
  builder: BotDefinition,
  options: CreateBotOptions | undefined
): void => {
  if (options === undefined) {
    return;
  }
  if (options.registration !== undefined) {
    builder.registration(options.registration);
  }
  if (options.keyboard !== undefined) {
    builder.keyboard(options.keyboard);
  }
  for (const btn of options.menuButtons ?? []) {
    builder.menuButton(btn);
  }
  for (const cmd of options.commands ?? []) {
    builder.command(cmd);
  }
  for (const act of options.actions ?? []) {
    builder.action(act);
  }
  if (options.stages !== undefined) {
    applyStagesToBuilder(builder, options.stages);
  }
  if (options.copy !== undefined) {
    builder.copy(options.copy);
  }
  for (const mw of options.middleware ?? []) {
    builder.use(mw);
  }
  if (options.onMessage !== undefined) {
    builder.onMessage(options.onMessage);
  }
  if (options.onError !== undefined) {
    builder.onError(options.onError);
  }
};

const extractConfigInput = (
  options: CreateBotOptions | undefined
): PulsegramConfigInput => {
  if (options === undefined) {
    return {};
  }
  return {
    botToken: options.botToken,
    apiBaseUrl: options.apiBaseUrl,
    dataDir: options.dataDir,
    hubHost: options.hubHost,
    hubPort: options.hubPort,
    hubUrl: options.hubUrl,
    hubSecret: options.hubSecret,
    registrationPassword: options.registrationPassword,
    registrationPasswordHash: options.registrationPasswordHash,
    adminUserId: options.adminUserId,
    loadDotEnv: options.loadDotEnv,
    env: options.env,
  };
};

export const createBot = (options?: CreateBotOptions): PulsegramBot => {
  let active = false;

  const assertNotActive = (): void => {
    if (active) {
      throw createValidationError(
        "Cannot modify bot configuration while the bot is running. Stop the bot first."
      );
    }
  };

  const base = createDefinitionInternal(options?.extension, assertNotActive);
  applyOptionsToBuilder(base, options);

  const configInput = extractConfigInput(options);

  const bot: PulsegramBot = {
    menuButton(def: BotMenuButtonDefinition) {
      base.menuButton(def);
      return this;
    },
    command(
      first: BotCommandDefinition | string,
      second?:
        | BotCommandDefinition["handler"]
        | Omit<BotCommandDefinition, "name" | "handler">,
      third?: BotCommandDefinition["handler"]
    ) {
      if (typeof first !== "string") {
        base.command(first);
      } else if (typeof second === "function") {
        base.command(first, second);
      } else if (second !== undefined && typeof third === "function") {
        base.command(first, second, third);
      } else {
        throw createValidationError(
          `Invalid command("${first}") arguments: handler function is required`
        );
      }
      return this;
    },
    action(
      first: BotActionDefinition | string,
      second?:
        | BotActionDefinition["handler"]
        | Omit<BotActionDefinition, "id" | "handler">,
      third?: BotActionDefinition["handler"]
    ) {
      if (typeof first !== "string") {
        base.action(first);
      } else if (typeof second === "function") {
        base.action(first, second);
      } else if (second !== undefined && typeof third === "function") {
        base.action(first, second, third);
      } else {
        throw createValidationError(
          `Invalid action("${first}") arguments: handler function is required`
        );
      }
      return this;
    },
    stage<K extends keyof BotStagesConfig>(
      stageName: K,
      hook: NonNullable<BotStagesConfig[K]>
    ) {
      base.stage(stageName, hook);
      return this;
    },
    keyboard(config: BotKeyboardConfig) {
      base.keyboard(config);
      return this;
    },
    registration(config: BotRegistrationConfig) {
      base.registration(config);
      return this;
    },
    copy(overrides: BotCopyOverrides) {
      base.copy(overrides);
      return this;
    },
    use(middleware: BotMiddleware) {
      base.use(middleware);
      return this;
    },
    onMessage(handler: (ctx: BotMessageContext) => unknown) {
      base.onMessage(handler);
      return this;
    },
    onError(handler: BotErrorHandler) {
      base.onError(handler);
      return this;
    },
    toExtension: () => base.toExtension(),
    start: async (startOptions?: StartBotOptions): Promise<RunningBot> => {
      if (active) {
        throw createValidationError(
          "Bot is already running. Call stop() before starting again."
        );
      }

      const extension = base.toExtension();
      const config = resolveConfig(configInput);

      active = true;
      let daemon: HubDaemon;
      try {
        const { startHubDaemon } = await import("../hub/server.js");
        daemon = await startHubDaemon({
          config,
          extension,
          logger: options?.logger,
          listenPort: startOptions?.listenPort,
          pollTimeoutSeconds: startOptions?.pollTimeoutSeconds,
          sweeperIntervalMs: startOptions?.sweeperIntervalMs,
          sseHeartbeatMs: startOptions?.sseHeartbeatMs,
          passwordEntryTtlMs: startOptions?.passwordEntryTtlMs,
          startPoller: startOptions?.startPoller,
        });
      } catch (error) {
        active = false;
        throw error;
      }

      const closed = daemon.closed.finally(() => {
        active = false;
      });

      const client = createClient({
        mode: "hub",
        hubUrl: daemon.hubUrl,
        hubSecret: daemon.hubSecret,
        dataDir: config.dataDir,
        botToken: config.botToken,
        apiBaseUrl: config.apiBaseUrl,
        autoSpawnDaemon: false,
        fallbackToDirect: false,
        defaultSource: options?.defaultSource,
        logger: options?.logger,
      });

      const stop = async (): Promise<void> => {
        try {
          await daemon.close();
        } finally {
          active = false;
        }
      };

      return {
        daemon,
        client,
        hubUrl: daemon.hubUrl,
        hubSecret: daemon.hubSecret,
        closed,
        stop,
      };
    },
    connect: async (
      connectOptions?: ConnectBotOptions
    ): Promise<ConnectedBot> => {
      if (active) {
        throw createValidationError(
          "Bot is already running or connected. Call stop() or disconnect() first."
        );
      }

      const extension = base.toExtension();
      active = true;

      let connected: ConnectedBot;
      try {
        const { connectRemoteBot } = await import("./remote-client.js");
        connected = await connectRemoteBot(extension, {
          ...connectOptions,
          configInput,
          createHubClient: createClient,
          logger: connectOptions?.logger ?? options?.logger,
        });
      } catch (error) {
        active = false;
        throw error;
      }

      const closed = connected.closed.finally(() => {
        active = false;
      });

      return {
        sessionId: connected.sessionId,
        isConnected: connected.isConnected,
        client: connected.client,
        closed,
        disconnect: async () => {
          try {
            await connected.disconnect();
          } finally {
            active = false;
          }
        },
      };
    },
  };

  return bot;
};
