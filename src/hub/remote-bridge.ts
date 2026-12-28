import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";

import type {
  BotStageName,
  RemoteBotManifest,
  RemoteInvocationAbortEvent,
  RemoteInvocationBase,
  RemoteInvocationRequest,
  RemoteInvocationResultPayload,
  RemoteStageManifestEntry,
  RemoteStagePayload,
} from "../bot/remote-protocol.js";
import type {
  BeforeFinalizeDecision,
  BeforeRegisterDecision,
  BotActionDefinition,
  BotCommandContext,
  BotCommandDefinition,
  BotContext,
  BotExtension,
  BotKeyboardBuiltinItem,
  BotKeyboardConfig,
  BotKeyboardLayoutRow,
  BotLeaveContext,
  BotMenuButtonDefinition,
  BotMessageContext,
  BotRegistrationConfig,
  BotRegistrationContext,
  BotStagesConfig,
  BotStartContext,
  BotVisibilityContext,
  BuiltinMenuButtonId,
  StageHookConfig,
  StageMessageInput,
  StageMessageResult,
} from "../bot/types.js";
import { validateBotExtension } from "../bot/validate.js";
import { createValidationError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { TelegramClient } from "../telegram/client.js";
import { syncDefaultBotCommands } from "./commands.js";
import type { UpdateRouter } from "./router.js";

const PENDING_STREAM_TIMEOUT_MS = 15_000;
const SHORT_RPC_LEASE_MS = 10_000;
const HANDLER_RPC_LEASE_MS = 30_000;
const MAX_TRACKED_CALLBACKS = 2000;

export const STATIC_EXTENSION_CONFLICT_MESSAGE =
  "Cannot attach remote bot extension when hub already has a static in-process extension configured.";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

const createDeferred = <T>(): Deferred<T> => {
  const target = new EventTarget();
  let settled = false;
  let outcome:
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: Error }
    | undefined;

  const wait = async (): Promise<T> => {
    if (!settled) {
      await once(target, "settled");
    }
    if (outcome?.ok === true) {
      return outcome.value;
    }
    throw outcome?.error ?? new Error("Remote invocation aborted");
  };

  return {
    promise: wait(),
    resolve: (value: T) => {
      if (settled) {
        return;
      }
      settled = true;
      outcome = { ok: true, value };
      target.dispatchEvent(new Event("settled"));
    },
    reject: (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      outcome = { ok: false, error };
      target.dispatchEvent(new Event("settled"));
    },
  };
};

interface PendingInvocation {
  readonly invocationId: string;
  readonly sessionId: string;
  readonly leaseMs: number;
  readonly deferred: Deferred<RemoteInvocationResultPayload>;
  leaseTimer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
}

interface RemoteSession {
  readonly sessionId: string;
  readonly manifest: RemoteBotManifest;
  readonly proxyExtension: BotExtension;
  streamRes: ServerResponse | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  readonly pendingInvocations: Map<string, PendingInvocation>;
  closed: boolean;
}

export interface RemoteExtensionBridgeOptions {
  readonly staticExtension?: BotExtension | undefined;
  readonly getRouter: () => UpdateRouter;
  readonly telegram: TelegramClient;
  readonly logger: Logger;
  readonly sseHeartbeatMs?: number | undefined;
}

export interface RemoteExtensionBridge {
  readonly registerSession: (manifest: RemoteBotManifest) => {
    readonly sessionId: string;
  };
  readonly attachStream: (sessionId: string, res: ServerResponse) => boolean;
  readonly detachSession: (sessionId: string) => boolean;
  readonly resolveInvocation: (
    invocationId: string,
    payload: RemoteInvocationResultPayload
  ) => boolean;
  readonly heartbeatInvocation: (
    invocationId: string,
    sessionId: string
  ) => boolean;
  readonly markCallbackAnswered: (callbackQueryId: string) => void;
  readonly consumeCallbackAnswered: (callbackQueryId: string) => boolean;
  readonly close: () => void;
}

const writeSseEvent = (
  res: ServerResponse,
  event: string,
  data: unknown
): void => {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStageMessageInput = (value: unknown): value is StageMessageInput =>
  typeof value === "string" || isRecord(value);

const toStageMessageResult = (value: unknown): StageMessageResult => {
  if (value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.filter((item): item is StageMessageInput =>
      isStageMessageInput(item)
    );
    return items;
  }
  if (isStageMessageInput(value)) {
    return value;
  }
  return undefined;
};

const isBeforeRegisterDecision = (
  value: unknown
): value is BeforeRegisterDecision => {
  if (!isRecord(value) || typeof value.action !== "string") {
    return false;
  }
  return (
    value.action === "allow" ||
    value.action === "deny" ||
    value.action === "require_password" ||
    value.action === "handled"
  );
};

const isBeforeFinalizeDecision = (
  value: unknown
): value is BeforeFinalizeDecision => {
  if (!isRecord(value) || typeof value.action !== "string") {
    return false;
  }
  return value.action === "allow" || value.action === "deny";
};

const isKeyboardLayoutRows = (
  value: unknown
): value is readonly BotKeyboardLayoutRow[] => Array.isArray(value);

const buildBaseFromContext = (
  sessionId: string,
  invocationId: string,
  ctx: Pick<
    BotContext,
    "chatId" | "user" | "receiver" | "isRegistered" | "isAdmin"
  >
): RemoteInvocationBase => ({
  invocationId,
  sessionId,
  chatId: ctx.chatId,
  user: ctx.user,
  receiver: ctx.receiver,
  isRegistered: ctx.isRegistered,
  isAdmin: ctx.isAdmin,
});

type InvokeRemoteFn = (
  sessionId: string,
  buildRequest: (invocationId: string) => RemoteInvocationRequest,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly leaseMs: number;
  }
) => Promise<RemoteInvocationResultPayload>;

const buildProxyStageHook = <TCtx extends BotContext>(params: {
  readonly sessionId: string;
  readonly stage: BotStageName;
  readonly entry: RemoteStageManifestEntry;
  readonly toPayload: (ctx: TCtx) => RemoteStagePayload;
  readonly invokeRemote: InvokeRemoteFn;
  readonly logger: Logger;
}): StageHookConfig<TCtx> => {
  const { sessionId, stage, entry, toPayload, invokeRemote, logger } = params;

  if (
    !entry.hasMessageFn &&
    !entry.hasHandler &&
    entry.staticMessage !== undefined
  ) {
    if (entry.explicitMode) {
      return {
        mode: entry.mode,
        message: entry.staticMessage,
      };
    }
    return entry.staticMessage;
  }

  const message = entry.hasMessageFn
    ? async (ctx: TCtx): Promise<StageMessageResult> => {
        try {
          const res = await invokeRemote(
            sessionId,
            (invocationId) => ({
              ...buildBaseFromContext(sessionId, invocationId, ctx),
              kind: "stage.message",
              stage,
              stagePayload: toPayload(ctx),
            }),
            { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
          );
          if (!res.ok) {
            logger.debug("Remote stage.message handler failed", {
              stage,
              error: res.error,
            });
            return undefined;
          }
          return toStageMessageResult(res.result);
        } catch (error) {
          logger.warn("Remote stage.message RPC failed", {
            stage,
            error: error instanceof Error ? error.message : String(error),
          });
          return undefined;
        }
      }
    : entry.staticMessage;

  const handler = entry.hasHandler
    ? async (ctx: TCtx): Promise<void> => {
        try {
          const res = await invokeRemote(
            sessionId,
            (invocationId) => ({
              ...buildBaseFromContext(sessionId, invocationId, ctx),
              kind: "stage.handler",
              stage,
              stagePayload: toPayload(ctx),
            }),
            { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
          );
          if (!res.ok) {
            logger.debug("Remote stage.handler failed", {
              stage,
              error: res.error,
            });
          }
        } catch (error) {
          logger.warn("Remote stage.handler RPC failed", {
            stage,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    : undefined;

  return {
    mode: entry.explicitMode ? entry.mode : undefined,
    message,
    handler,
  };
};

const startCtxToPayload = (ctx: BotStartContext): RemoteStagePayload => ({
  ctxKind: "start",
  message: ctx.message,
  startPayload: ctx.startPayload,
});

const regCtxToPayload = (ctx: BotRegistrationContext): RemoteStagePayload => ({
  ctxKind: "registration",
  message: ctx.message,
  receiver: ctx.receiver,
});

const cmdCtxToPayload = (ctx: BotCommandContext): RemoteStagePayload => ({
  ctxKind: "command",
  message: ctx.message,
  command: ctx.command,
  args: ctx.args,
  fromButton: ctx.fromButton,
});

const msgCtxToPayload = (ctx: BotMessageContext): RemoteStagePayload => ({
  ctxKind: "message",
  message: ctx.message,
  text: ctx.text,
});

const leaveCtxToPayload = (ctx: BotLeaveContext): RemoteStagePayload => ({
  ctxKind: "leave",
  reason: ctx.reason,
  removedByAdminId: ctx.removedByAdminId,
});

const buildProxyStages = (
  sessionId: string,
  stages: RemoteBotManifest["stages"],
  invokeRemote: InvokeRemoteFn,
  logger: Logger
): BotStagesConfig | undefined => {
  if (stages === undefined) {
    return undefined;
  }
  const make = <TCtx extends BotContext>(
    stage: BotStageName,
    entry: RemoteStageManifestEntry | undefined,
    toPayload: (ctx: TCtx) => RemoteStagePayload
  ): StageHookConfig<TCtx> | undefined =>
    entry === undefined
      ? undefined
      : buildProxyStageHook({
          sessionId,
          stage,
          entry,
          toPayload,
          invokeRemote,
          logger,
        });

  return {
    beforeRegisterPrompt: make(
      "beforeRegisterPrompt",
      stages.beforeRegisterPrompt,
      startCtxToPayload
    ),
    unregisteredMessage: make(
      "unregisteredMessage",
      stages.unregisteredMessage,
      msgCtxToPayload
    ),
    invalidPassword: make(
      "invalidPassword",
      stages.invalidPassword,
      msgCtxToPayload
    ),
    passwordLockout: make(
      "passwordLockout",
      stages.passwordLockout,
      msgCtxToPayload
    ),
    afterRegister: make("afterRegister", stages.afterRegister, regCtxToPayload),
    alreadyRegistered: make(
      "alreadyRegistered",
      stages.alreadyRegistered,
      startCtxToPayload
    ),
    help: make("help", stages.help, cmdCtxToPayload),
    leave: make("leave", stages.leave, leaveCtxToPayload),
    removedByAdmin: make(
      "removedByAdmin",
      stages.removedByAdmin,
      leaveCtxToPayload
    ),
    unknownCommand: make(
      "unknownCommand",
      stages.unknownCommand,
      cmdCtxToPayload
    ),
  };
};

const buildProxyRegistration = (
  sessionId: string,
  reg: RemoteBotManifest["registration"],
  invokeRemote: InvokeRemoteFn
): BotRegistrationConfig | undefined => {
  if (reg === undefined) {
    return undefined;
  }
  return {
    mode: reg.mode,
    beforeRegister: reg.hasBeforeRegister
      ? async (ctx): Promise<BeforeRegisterDecision> => {
          const res = await invokeRemote(
            sessionId,
            (invocationId) => ({
              ...buildBaseFromContext(sessionId, invocationId, ctx),
              kind: "beforeRegister",
              message: ctx.message,
              startPayload: ctx.startPayload,
            }),
            { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
          );
          if (!res.ok) {
            throw new Error(res.error);
          }
          if (!isBeforeRegisterDecision(res.result)) {
            throw new Error("Invalid beforeRegister decision from remote bot");
          }
          return res.result;
        }
      : undefined,
    beforeFinalizeRegister: reg.hasBeforeFinalizeRegister
      ? async (ctx): Promise<BeforeFinalizeDecision> => {
          const res = await invokeRemote(
            sessionId,
            (invocationId) => ({
              ...buildBaseFromContext(sessionId, invocationId, ctx),
              kind: "beforeFinalizeRegister",
              message: ctx.message,
              startPayload: ctx.startPayload,
            }),
            { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
          );
          if (!res.ok) {
            throw new Error(res.error);
          }
          if (!isBeforeFinalizeDecision(res.result)) {
            throw new Error(
              "Invalid beforeFinalizeRegister decision from remote bot"
            );
          }
          return res.result;
        }
      : undefined,
  };
};

const buildProxyKeyboard = (
  sessionId: string,
  kb: RemoteBotManifest["keyboard"],
  invokeRemote: InvokeRemoteFn,
  logger: Logger
): BotKeyboardConfig | undefined => {
  if (kb === undefined) {
    return undefined;
  }
  return {
    hideBuiltins: kb.hideBuiltins,
    builtinLabels: kb.builtinLabels,
    inputFieldPlaceholder: kb.inputFieldPlaceholder,
    unregisteredKeyboard: kb.unregisteredKeyboard,
    layout: kb.hasDynamicLayout
      ? async (
          visCtx: BotVisibilityContext,
          builtins: Readonly<
            Record<BuiltinMenuButtonId, BotKeyboardBuiltinItem>
          >
        ): Promise<readonly BotKeyboardLayoutRow[]> => {
          try {
            const res = await invokeRemote(
              sessionId,
              (invocationId) => ({
                ...buildBaseFromContext(sessionId, invocationId, visCtx),
                kind: "keyboard.layout",
                builtins,
              }),
              { leaseMs: SHORT_RPC_LEASE_MS }
            );
            if (!res.ok || !isKeyboardLayoutRows(res.result)) {
              return [];
            }
            return res.result;
          } catch (error) {
            logger.warn(
              "Remote keyboard.layout RPC failed; falling back to empty layout",
              {
                error: error instanceof Error ? error.message : String(error),
              }
            );
            return [];
          }
        }
      : undefined,
  };
};

const buildProxyMenuButtons = (
  sessionId: string,
  buttons: RemoteBotManifest["menuButtons"],
  invokeRemote: InvokeRemoteFn,
  logger: Logger
): readonly BotMenuButtonDefinition[] | undefined => {
  if (buttons === undefined) {
    return undefined;
  }
  return buttons.map((btn) => ({
    id: btn.id,
    label: btn.label,
    placement: btn.placement,
    row: btn.row,
    order: btn.order,
    concurrency: btn.concurrency,
    visibility:
      btn.visibility === "dynamic"
        ? async (visCtx: BotVisibilityContext): Promise<boolean> => {
            try {
              const res = await invokeRemote(
                sessionId,
                (invocationId) => ({
                  ...buildBaseFromContext(sessionId, invocationId, visCtx),
                  kind: "menuButton.visibility",
                  buttonId: btn.id,
                }),
                { leaseMs: SHORT_RPC_LEASE_MS }
              );
              return res.ok && res.result === true;
            } catch (error) {
              logger.warn(
                "Remote menuButton.visibility RPC failed; hiding button",
                {
                  buttonId: btn.id,
                  error: error instanceof Error ? error.message : String(error),
                }
              );
              return false;
            }
          }
        : btn.visibility,
    handler: async (ctx): Promise<void> => {
      try {
        const res = await invokeRemote(
          sessionId,
          (invocationId) => ({
            ...buildBaseFromContext(sessionId, invocationId, ctx),
            kind: "menuButton.handler",
            buttonId: btn.id,
            message: ctx.message,
          }),
          { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
        );
        if (!res.ok) {
          logger.debug("Remote menuButton.handler failed", {
            buttonId: btn.id,
            error: res.error,
          });
        }
      } catch (error) {
        logger.warn("Remote menuButton.handler RPC failed", {
          buttonId: btn.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
};

const buildProxyCommands = (
  sessionId: string,
  commands: RemoteBotManifest["commands"],
  invokeRemote: InvokeRemoteFn,
  logger: Logger
): readonly BotCommandDefinition[] | undefined => {
  if (commands === undefined) {
    return undefined;
  }
  return commands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    access: cmd.access,
    showInMenu: cmd.showInMenu,
    concurrency: cmd.concurrency,
    handler: async (ctx): Promise<void> => {
      try {
        const res = await invokeRemote(
          sessionId,
          (invocationId) => ({
            ...buildBaseFromContext(sessionId, invocationId, ctx),
            kind: "command.handler",
            command: ctx.command,
            args: ctx.args,
            message: ctx.message,
          }),
          { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
        );
        if (!res.ok) {
          logger.debug("Remote command.handler failed", {
            command: cmd.name,
            error: res.error,
          });
        }
      } catch (error) {
        logger.warn("Remote command.handler RPC failed", {
          command: cmd.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
};

const buildProxyActions = (
  sessionId: string,
  actions: RemoteBotManifest["actions"],
  invokeRemote: InvokeRemoteFn,
  markCallbackAnswered: (callbackQueryId: string) => void,
  logger: Logger
): readonly BotActionDefinition[] | undefined => {
  if (actions === undefined) {
    return undefined;
  }
  return actions.map((act) => ({
    id: act.id,
    access: act.access,
    concurrency: act.concurrency,
    handler: async (ctx): Promise<void> => {
      try {
        const res = await invokeRemote(
          sessionId,
          (invocationId) => ({
            ...buildBaseFromContext(sessionId, invocationId, ctx),
            kind: "action.handler",
            actionId: ctx.actionId,
            payload: ctx.payload,
            callbackQuery: ctx.callbackQuery,
          }),
          { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
        );
        if (res.callbackAnswered === true) {
          markCallbackAnswered(ctx.callbackQuery.id);
        }
        if (!res.ok) {
          logger.debug("Remote action.handler failed", {
            actionId: act.id,
            error: res.error,
          });
        }
      } catch (error) {
        logger.warn("Remote action.handler RPC failed", {
          actionId: act.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  }));
};

export const createRemoteExtensionBridge = (
  options: RemoteExtensionBridgeOptions
): RemoteExtensionBridge => {
  const {
    staticExtension,
    getRouter,
    telegram,
    logger,
    sseHeartbeatMs = 15_000,
  } = options;

  let activeSession: RemoteSession | null = null;
  const answeredCallbackIds = new Set<string>();

  const markCallbackAnswered = (callbackQueryId: string): void => {
    if (answeredCallbackIds.size >= MAX_TRACKED_CALLBACKS) {
      const oldest = answeredCallbackIds.values().next().value;
      if (oldest !== undefined) {
        answeredCallbackIds.delete(oldest);
      }
    }
    answeredCallbackIds.add(callbackQueryId);
  };

  const consumeCallbackAnswered = (callbackQueryId: string): boolean =>
    answeredCallbackIds.delete(callbackQueryId);

  const settlePendingInvocation = (
    session: RemoteSession,
    pending: PendingInvocation,
    outcome:
      | {
          readonly kind: "resolve";
          readonly payload: RemoteInvocationResultPayload;
        }
      | { readonly kind: "reject"; readonly error: Error }
  ): void => {
    clearTimeout(pending.leaseTimer);
    pending.cleanupAbort();
    session.pendingInvocations.delete(pending.invocationId);
    if (outcome.kind === "resolve") {
      pending.deferred.resolve(outcome.payload);
    } else {
      pending.deferred.reject(outcome.error);
    }
  };

  const teardownSession = (
    session: RemoteSession,
    reason: string,
    restoreRouter: boolean
  ): void => {
    if (session.closed) {
      return;
    }
    session.closed = true;

    if (session.connectTimer !== null) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }
    if (session.heartbeatTimer !== null) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }

    const abortError = new Error(reason);
    for (const pending of session.pendingInvocations.values()) {
      settlePendingInvocation(session, pending, {
        kind: "reject",
        error: abortError,
      });
    }

    const res = session.streamRes;
    session.streamRes = null;
    if (res !== null && !res.writableEnded && !res.destroyed) {
      res.end();
    }

    if (activeSession === session) {
      activeSession = null;
      if (restoreRouter) {
        getRouter().setExtension(staticExtension);
        void syncDefaultBotCommands(telegram, logger, staticExtension);
      }
    }
  };

  const invokeRemote: InvokeRemoteFn = async (
    sessionId,
    buildRequest,
    rpcOptions
  ) => {
    const session = activeSession;
    if (
      session === null ||
      session.sessionId !== sessionId ||
      session.closed ||
      session.streamRes === null ||
      session.streamRes.writableEnded ||
      session.streamRes.destroyed
    ) {
      throw new Error("Remote bot extension stream is disconnected");
    }

    if (rpcOptions.signal?.aborted === true) {
      return { sessionId, ok: true };
    }

    const invocationId = randomUUID();
    const request = buildRequest(invocationId);
    const deferred = createDeferred<RemoteInvocationResultPayload>();

    const onSignalAbort = (): void => {
      const current = session.pendingInvocations.get(invocationId);
      if (current === undefined) {
        return;
      }
      if (session.streamRes !== null) {
        const abortEvent: RemoteInvocationAbortEvent = {
          invocationId,
          sessionId,
        };
        writeSseEvent(session.streamRes, "bot.invocation.abort", abortEvent);
      }
      settlePendingInvocation(session, current, {
        kind: "resolve",
        payload: { sessionId, ok: true },
      });
    };

    rpcOptions.signal?.addEventListener("abort", onSignalAbort, { once: true });

    const leaseTimer = setTimeout(() => {
      const current = session.pendingInvocations.get(invocationId);
      if (current !== undefined) {
        settlePendingInvocation(session, current, {
          kind: "reject",
          error: new Error(
            `Remote invocation ${invocationId} timed out after ${String(rpcOptions.leaseMs)}ms`
          ),
        });
      }
    }, rpcOptions.leaseMs);
    leaseTimer.unref();

    const pending: PendingInvocation = {
      invocationId,
      sessionId,
      leaseMs: rpcOptions.leaseMs,
      deferred,
      leaseTimer,
      cleanupAbort: () => {
        rpcOptions.signal?.removeEventListener("abort", onSignalAbort);
      },
    };

    session.pendingInvocations.set(invocationId, pending);
    writeSseEvent(session.streamRes, "bot.invocation", request);

    return await deferred.promise;
  };

  const buildProxyExtension = (
    sessionId: string,
    manifest: RemoteBotManifest
  ): BotExtension => ({
    registration: buildProxyRegistration(
      sessionId,
      manifest.registration,
      invokeRemote
    ),
    keyboard: buildProxyKeyboard(
      sessionId,
      manifest.keyboard,
      invokeRemote,
      logger
    ),
    menuButtons: buildProxyMenuButtons(
      sessionId,
      manifest.menuButtons,
      invokeRemote,
      logger
    ),
    commands: buildProxyCommands(
      sessionId,
      manifest.commands,
      invokeRemote,
      logger
    ),
    actions: buildProxyActions(
      sessionId,
      manifest.actions,
      invokeRemote,
      markCallbackAnswered,
      logger
    ),
    stages: buildProxyStages(sessionId, manifest.stages, invokeRemote, logger),
    copy: manifest.copy,
    onMessage: manifest.hasOnMessage
      ? async (ctx): Promise<void> => {
          try {
            const res = await invokeRemote(
              sessionId,
              (invocationId) => ({
                ...buildBaseFromContext(sessionId, invocationId, ctx),
                kind: "onMessage",
                message: ctx.message,
                text: ctx.text,
              }),
              { signal: ctx.signal, leaseMs: HANDLER_RPC_LEASE_MS }
            );
            if (!res.ok) {
              logger.debug("Remote onMessage handler failed", {
                error: res.error,
              });
            }
          } catch (error) {
            logger.warn("Remote onMessage RPC failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      : undefined,
  });

  const registerSession = (
    manifest: RemoteBotManifest
  ): { readonly sessionId: string } => {
    if (staticExtension !== undefined) {
      throw createValidationError(STATIC_EXTENSION_CONFLICT_MESSAGE);
    }

    const sessionId = randomUUID();
    const proxyExtension = buildProxyExtension(sessionId, manifest);
    validateBotExtension(proxyExtension);

    if (activeSession !== null) {
      teardownSession(
        activeSession,
        "Superseded by a new remote bot session",
        false
      );
    }

    const connectTimer = setTimeout(() => {
      if (session.streamRes === null && !session.closed) {
        logger.debug("Timed out waiting for remote bot SSE stream attachment", {
          sessionId,
        });
        teardownSession(
          session,
          "Remote bot stream did not attach in time",
          true
        );
      }
    }, PENDING_STREAM_TIMEOUT_MS);
    connectTimer.unref();

    const session: RemoteSession = {
      sessionId,
      manifest,
      proxyExtension,
      streamRes: null,
      connectTimer,
      heartbeatTimer: null,
      pendingInvocations: new Map(),
      closed: false,
    };

    activeSession = session;
    return { sessionId };
  };

  const attachStream = (sessionId: string, res: ServerResponse): boolean => {
    const session = activeSession;
    if (
      session === null ||
      session.sessionId !== sessionId ||
      session.closed ||
      session.streamRes !== null
    ) {
      return false;
    }

    if (session.connectTimer !== null) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }

    session.streamRes = res;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": connected\n\n");

    getRouter().setExtension(session.proxyExtension);
    void syncDefaultBotCommands(telegram, logger, session.proxyExtension);

    session.heartbeatTimer = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(": heartbeat\n\n");
      }
    }, sseHeartbeatMs);
    session.heartbeatTimer.unref();

    res.once("close", () => {
      teardownSession(session, "Remote bot SSE stream closed", true);
    });

    logger.info("Remote bot extension attached", { sessionId });
    return true;
  };

  const detachSession = (sessionId: string): boolean => {
    const session = activeSession;
    if (session === null || session.sessionId !== sessionId) {
      return false;
    }
    teardownSession(session, "Remote bot extension detached", true);
    logger.info("Remote bot extension detached", { sessionId });
    return true;
  };

  const resolveInvocation = (
    invocationId: string,
    payload: RemoteInvocationResultPayload
  ): boolean => {
    const session = activeSession;
    if (session === null || session.sessionId !== payload.sessionId) {
      return false;
    }
    const pending = session.pendingInvocations.get(invocationId);
    if (pending === undefined) {
      return false;
    }
    settlePendingInvocation(session, pending, { kind: "resolve", payload });
    return true;
  };

  const heartbeatInvocation = (
    invocationId: string,
    sessionId: string
  ): boolean => {
    const session = activeSession;
    if (session === null || session.sessionId !== sessionId) {
      return false;
    }
    const pending = session.pendingInvocations.get(invocationId);
    if (pending === undefined) {
      return false;
    }
    clearTimeout(pending.leaseTimer);
    pending.leaseTimer = setTimeout(() => {
      const current = session.pendingInvocations.get(invocationId);
      if (current !== undefined) {
        settlePendingInvocation(session, current, {
          kind: "reject",
          error: new Error(
            `Remote invocation ${invocationId} timed out after ${String(pending.leaseMs)}ms`
          ),
        });
      }
    }, pending.leaseMs);
    pending.leaseTimer.unref();
    return true;
  };

  const close = (): void => {
    if (activeSession !== null) {
      teardownSession(activeSession, "Hub daemon shutting down", false);
    }
    answeredCallbackIds.clear();
  };

  return {
    registerSession,
    attachStream,
    detachSession,
    resolveInvocation,
    heartbeatInvocation,
    markCallbackAnswered,
    consumeCallbackAnswered,
    close,
  };
};
