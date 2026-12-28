import { z } from "zod";

import type { ReceiverRecord } from "../core/types.js";
import { InlineButtonsRowsSchema, PromptButtonSchema } from "../hub/schemas.js";
import type {
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUser,
} from "../telegram/types.js";
import type {
  BotAccessLevel,
  BotCopyOverrides,
  BotExtension,
  BotKeyboardBuiltinItem,
  BotKeyboardLayoutRow,
  BotMenuButtonPlacement,
  BotStagesConfig,
  BuiltinMenuButtonId,
  HandlerConcurrencyPolicy,
  RegistrationMode,
  StageHookConfig,
  StageMessageInput,
  StageMessageMode,
} from "./types.js";

export type BotStageName = keyof BotStagesConfig;

export interface RemoteStageManifestEntry {
  readonly mode?: StageMessageMode | undefined;
  readonly explicitMode: boolean;
  readonly staticMessage?: StageMessageInput | undefined;
  readonly hasMessageFn: boolean;
  readonly hasHandler: boolean;
}

export interface RemoteMenuButtonManifestEntry {
  readonly id: string;
  readonly label: string;
  readonly visibility:
    | "all"
    | "subscriber"
    | "admin"
    | "unregistered"
    | "dynamic";
  readonly placement?: BotMenuButtonPlacement | undefined;
  readonly row?: number | undefined;
  readonly order?: number | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
}

export interface RemoteCommandManifestEntry {
  readonly name: string;
  readonly description?: string | undefined;
  readonly access?: BotAccessLevel | undefined;
  readonly showInMenu?: boolean | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
}

export interface RemoteActionManifestEntry {
  readonly id: string;
  readonly access?: BotAccessLevel | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
}

export interface RemoteBotManifest {
  readonly registration?:
    | {
        readonly mode?: RegistrationMode | undefined;
        readonly hasBeforeRegister: boolean;
        readonly hasBeforeFinalizeRegister: boolean;
      }
    | undefined;
  readonly keyboard?:
    | {
        readonly hideBuiltins?: readonly BuiltinMenuButtonId[] | undefined;
        readonly builtinLabels?:
          | Partial<Readonly<Record<BuiltinMenuButtonId, string>>>
          | undefined;
        readonly inputFieldPlaceholder?: string | undefined;
        readonly unregisteredKeyboard?:
          | readonly BotKeyboardLayoutRow[]
          | undefined;
        readonly hasDynamicLayout: boolean;
      }
    | undefined;
  readonly menuButtons?: readonly RemoteMenuButtonManifestEntry[] | undefined;
  readonly commands?: readonly RemoteCommandManifestEntry[] | undefined;
  readonly actions?: readonly RemoteActionManifestEntry[] | undefined;
  readonly stages?:
    | Partial<
        Readonly<Record<BotStageName, RemoteStageManifestEntry | undefined>>
      >
    | undefined;
  readonly copy?: BotCopyOverrides | undefined;
  readonly hasOnMessage: boolean;
}

export interface RemoteInvocationBase {
  readonly invocationId: string;
  readonly sessionId: string;
  readonly chatId: number;
  readonly user: TelegramUser | null;
  readonly receiver: ReceiverRecord | null;
  readonly isRegistered: boolean;
  readonly isAdmin: boolean;
}

export type RemoteStagePayload =
  | {
      readonly ctxKind: "start";
      readonly message: TelegramMessage;
      readonly startPayload?: string | undefined;
    }
  | {
      readonly ctxKind: "registration";
      readonly message: TelegramMessage;
      readonly receiver: ReceiverRecord;
    }
  | {
      readonly ctxKind: "command";
      readonly message: TelegramMessage;
      readonly command: string;
      readonly args: string;
      readonly fromButton: boolean;
    }
  | {
      readonly ctxKind: "message";
      readonly message: TelegramMessage;
      readonly text: string;
    }
  | {
      readonly ctxKind: "leave";
      readonly reason: "self" | "admin";
      readonly removedByAdminId?: number | undefined;
    };

export type RemoteInvocationRequest =
  | (RemoteInvocationBase & {
      readonly kind: "beforeRegister" | "beforeFinalizeRegister";
      readonly message: TelegramMessage;
      readonly startPayload?: string | undefined;
    })
  | (RemoteInvocationBase & {
      readonly kind: "menuButton.handler";
      readonly buttonId: string;
      readonly message: TelegramMessage;
    })
  | (RemoteInvocationBase & {
      readonly kind: "menuButton.visibility";
      readonly buttonId: string;
    })
  | (RemoteInvocationBase & {
      readonly kind: "keyboard.layout";
      readonly builtins: Readonly<
        Record<BuiltinMenuButtonId, BotKeyboardBuiltinItem>
      >;
    })
  | (RemoteInvocationBase & {
      readonly kind: "command.handler";
      readonly command: string;
      readonly args: string;
      readonly message: TelegramMessage;
    })
  | (RemoteInvocationBase & {
      readonly kind: "action.handler";
      readonly actionId: string;
      readonly payload?: string | undefined;
      readonly callbackQuery: TelegramCallbackQuery;
    })
  | (RemoteInvocationBase & {
      readonly kind: "stage.message" | "stage.handler";
      readonly stage: BotStageName;
      readonly stagePayload: RemoteStagePayload;
    })
  | (RemoteInvocationBase & {
      readonly kind: "onMessage";
      readonly message: TelegramMessage;
      readonly text: string;
    });

export interface RemoteInvocationAbortEvent {
  readonly invocationId: string;
  readonly sessionId: string;
}

export type RemoteInvocationResultPayload =
  | {
      readonly sessionId: string;
      readonly ok: true;
      readonly result?: unknown;
      readonly callbackAnswered?: boolean | undefined;
    }
  | {
      readonly sessionId: string;
      readonly ok: false;
      readonly error: string;
      readonly callbackAnswered?: boolean | undefined;
    };

const serializeStageHook = (
  hook: StageHookConfig<never>
): RemoteStageManifestEntry => {
  if (typeof hook === "string") {
    return {
      explicitMode: false,
      staticMessage: hook,
      hasMessageFn: false,
      hasHandler: false,
    };
  }
  if (typeof hook === "function") {
    return {
      explicitMode: false,
      hasMessageFn: true,
      hasHandler: false,
    };
  }
  if (
    "text" in hook ||
    "html" in hook ||
    "inlineButtons" in hook ||
    "replyKeyboard" in hook ||
    "silent" in hook
  ) {
    return {
      explicitMode: false,
      staticMessage: hook,
      hasMessageFn: false,
      hasHandler: false,
    };
  }
  const rawMessage = "message" in hook ? hook.message : undefined;
  const hasMessageFn = typeof rawMessage === "function";
  const staticMessage =
    rawMessage !== undefined && !hasMessageFn ? rawMessage : undefined;
  const mode = "mode" in hook ? hook.mode : undefined;
  const hasHandler = "handler" in hook && typeof hook.handler === "function";
  return {
    mode,
    explicitMode: mode !== undefined,
    staticMessage,
    hasMessageFn,
    hasHandler,
  };
};

const serializeStageEntry = (
  stages: BotStagesConfig,
  name: BotStageName
): RemoteStageManifestEntry | undefined => {
  const hook = stages[name];
  return hook === undefined ? undefined : serializeStageHook(hook);
};

const STAGE_NAMES: readonly BotStageName[] = [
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

const serializeStages = (
  stages: BotStagesConfig | undefined
):
  | Partial<
      Readonly<Record<BotStageName, RemoteStageManifestEntry | undefined>>
    >
  | undefined => {
  if (stages === undefined) {
    return undefined;
  }
  const out: Partial<
    Record<BotStageName, RemoteStageManifestEntry | undefined>
  > = {};
  let count = 0;
  for (const name of STAGE_NAMES) {
    const entry = serializeStageEntry(stages, name);
    if (entry !== undefined) {
      out[name] = entry;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
};

export const serializeBotManifest = (
  extension: BotExtension
): RemoteBotManifest => ({
  registration:
    extension.registration === undefined
      ? undefined
      : {
          mode: extension.registration.mode,
          hasBeforeRegister:
            typeof extension.registration.beforeRegister === "function",
          hasBeforeFinalizeRegister:
            typeof extension.registration.beforeFinalizeRegister === "function",
        },
  keyboard:
    extension.keyboard === undefined
      ? undefined
      : {
          hideBuiltins:
            extension.keyboard.hideBuiltins === undefined
              ? undefined
              : [...extension.keyboard.hideBuiltins],
          builtinLabels:
            extension.keyboard.builtinLabels === undefined
              ? undefined
              : { ...extension.keyboard.builtinLabels },
          inputFieldPlaceholder: extension.keyboard.inputFieldPlaceholder,
          unregisteredKeyboard:
            extension.keyboard.unregisteredKeyboard === undefined
              ? undefined
              : extension.keyboard.unregisteredKeyboard.map((row) => [...row]),
          hasDynamicLayout: typeof extension.keyboard.layout === "function",
        },
  menuButtons:
    extension.menuButtons === undefined
      ? undefined
      : extension.menuButtons.map((btn) => ({
          id: btn.id,
          label: btn.label,
          visibility:
            typeof btn.visibility === "function"
              ? "dynamic"
              : (btn.visibility ?? "subscriber"),
          placement: btn.placement,
          row: btn.row,
          order: btn.order,
          concurrency: btn.concurrency,
        })),
  commands:
    extension.commands === undefined
      ? undefined
      : extension.commands.map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          access: cmd.access,
          showInMenu: cmd.showInMenu,
          concurrency: cmd.concurrency,
        })),
  actions:
    extension.actions === undefined
      ? undefined
      : extension.actions.map((act) => ({
          id: act.id,
          access: act.access,
          concurrency: act.concurrency,
        })),
  stages: serializeStages(extension.stages),
  copy: extension.copy,
  hasOnMessage: typeof extension.onMessage === "function",
});

const BuiltinMenuButtonIdSchema = z.enum([
  "mute",
  "unmute",
  "status",
  "subscribers",
  "password",
  "leave",
]);

const BotAccessLevelSchema = z.enum([
  "registered",
  "admin",
  "unregistered",
  "any",
]);

const HandlerConcurrencyPolicySchema = z.enum([
  "cancel-previous",
  "ignore",
  "parallel",
]);

const StageMessageModeSchema = z.enum(["replace", "before", "after"]);
const RegistrationModeSchema = z.enum(["password", "open"]);
const BotMenuButtonPlacementSchema = z.enum(["top", "bottom"]);

const KeyboardButtonItemSchema = z.union([
  z.string(),
  z.object({ text: z.string() }),
]);

const KeyboardLayoutRowSchema = z.array(KeyboardButtonItemSchema);

const ReplyKeyboardMarkupSchema = z.object({
  keyboard: z.array(z.array(z.object({ text: z.string() }))),
  resize_keyboard: z.boolean().optional(),
  is_persistent: z.boolean().optional(),
  one_time_keyboard: z.boolean().optional(),
  input_field_placeholder: z.string().optional(),
});

export const BotMessagePayloadSchema = z.object({
  text: z.string().optional(),
  html: z.string().optional(),
  inlineButtons: InlineButtonsRowsSchema.optional(),
  silent: z.boolean().optional(),
  replyKeyboard: z
    .union([ReplyKeyboardMarkupSchema, z.object({ remove: z.literal(true) })])
    .optional(),
});

export const StageMessageInputSchema = z.union([
  z.string(),
  BotMessagePayloadSchema,
]);

const RemoteStageManifestEntrySchema = z.object({
  mode: StageMessageModeSchema.optional(),
  explicitMode: z.boolean(),
  staticMessage: StageMessageInputSchema.optional(),
  hasMessageFn: z.boolean(),
  hasHandler: z.boolean(),
});

const BotCopyButtonsOverrideSchema = z.strictObject({
  refresh: z.string().optional(),
  cancelAll: z.string().optional(),
  unmuteNow: z.string().optional(),
  confirmLeave: z.string().optional(),
  confirmRemove: z.string().optional(),
  cancel: z.string().optional(),
});

const BotCopyToastsOverrideSchema = z.strictObject({
  adminOnly: z.string().optional(),
  subscribersRefreshed: z.string().optional(),
  subscriberNotFound: z.string().optional(),
  subscriberAlreadyRemoved: z.string().optional(),
  promptAlreadyClosed: z.string().optional(),
  cancelled: z.string().optional(),
  statusRefreshed: z.string().optional(),
  pendingRefreshed: z.string().optional(),
  invalidDuration: z.string().optional(),
  unmuted: z.string().optional(),
  unregistered: z.string().optional(),
  unrecognizedButton: z.string().optional(),
  promptInactive: z.string().optional(),
});

const BotCopyMessagesOverrideSchema = z.strictObject({
  helpHtml: z.string().optional(),
  pendingEmptyHtml: z.string().optional(),
  mutePromptLine: z.string().optional(),
  unmutedHtml: z.string().optional(),
  historyEmptyHtml: z.string().optional(),
  leaveConfirmHtml: z.string().optional(),
  leaveCancelledHtml: z.string().optional(),
  leaveDoneCommandHtml: z.string().optional(),
  leaveDoneCallbackEditHtml: z.string().optional(),
  leaveDoneCallbackFollowUpHtml: z.string().optional(),
  adminOnlyHtml: z.string().optional(),
  subscribersEmptyHtml: z.string().optional(),
  removedByAdminNoticeHtml: z.string().optional(),
  passwordPromptHtml: z.string().optional(),
  passwordUpdatedEditHtml: z.string().optional(),
  passwordUpdatedMessageHtml: z.string().optional(),
  passwordCancelledHtml: z.string().optional(),
  passwordExpiredHtml: z.string().optional(),
  passwordEmptyHtml: z.string().optional(),
  registrationWelcomeHtml: z.string().optional(),
  registrationInvalidPasswordHtml: z.string().optional(),
});

export const BotCopyOverridesSchema = z.strictObject({
  startCommandDescription: z.string().optional(),
  inputFieldPlaceholder: z.string().optional(),
  oversizeDocumentCaption: z.string().optional(),
  buttons: BotCopyButtonsOverrideSchema.optional(),
  toasts: BotCopyToastsOverrideSchema.optional(),
  messages: BotCopyMessagesOverrideSchema.optional(),
});

export const RemoteBotManifestSchema = z.object({
  registration: z
    .object({
      mode: RegistrationModeSchema.optional(),
      hasBeforeRegister: z.boolean(),
      hasBeforeFinalizeRegister: z.boolean(),
    })
    .optional(),
  keyboard: z
    .object({
      hideBuiltins: z.array(BuiltinMenuButtonIdSchema).optional(),
      builtinLabels: z.record(z.string(), z.string()).optional(),
      inputFieldPlaceholder: z.string().optional(),
      unregisteredKeyboard: z.array(KeyboardLayoutRowSchema).optional(),
      hasDynamicLayout: z.boolean(),
    })
    .optional(),
  menuButtons: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        visibility: z.enum([
          "all",
          "subscriber",
          "admin",
          "unregistered",
          "dynamic",
        ]),
        placement: BotMenuButtonPlacementSchema.optional(),
        row: z.number().int().nonnegative().optional(),
        order: z.number().optional(),
        concurrency: HandlerConcurrencyPolicySchema.optional(),
      })
    )
    .optional(),
  commands: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        access: BotAccessLevelSchema.optional(),
        showInMenu: z.boolean().optional(),
        concurrency: HandlerConcurrencyPolicySchema.optional(),
      })
    )
    .optional(),
  actions: z
    .array(
      z.object({
        id: z.string(),
        access: BotAccessLevelSchema.optional(),
        concurrency: HandlerConcurrencyPolicySchema.optional(),
      })
    )
    .optional(),
  stages: z
    .object({
      beforeRegisterPrompt: RemoteStageManifestEntrySchema.optional(),
      unregisteredMessage: RemoteStageManifestEntrySchema.optional(),
      invalidPassword: RemoteStageManifestEntrySchema.optional(),
      passwordLockout: RemoteStageManifestEntrySchema.optional(),
      afterRegister: RemoteStageManifestEntrySchema.optional(),
      alreadyRegistered: RemoteStageManifestEntrySchema.optional(),
      help: RemoteStageManifestEntrySchema.optional(),
      leave: RemoteStageManifestEntrySchema.optional(),
      removedByAdmin: RemoteStageManifestEntrySchema.optional(),
      unknownCommand: RemoteStageManifestEntrySchema.optional(),
    })
    .optional(),
  copy: BotCopyOverridesSchema.optional(),
  hasOnMessage: z.boolean(),
});

export const RemoteInvocationResultSchema = z.discriminatedUnion("ok", [
  z.object({
    sessionId: z.string().min(1),
    ok: z.literal(true),
    result: z.unknown().optional(),
    callbackAnswered: z.boolean().optional(),
  }),
  z.object({
    sessionId: z.string().min(1),
    ok: z.literal(false),
    error: z.string(),
    callbackAnswered: z.boolean().optional(),
  }),
]);

export const RemoteInvocationHeartbeatSchema = z.object({
  sessionId: z.string().min(1),
});

export const BotReplyBodySchema = z.object({
  chatId: z.number().int().positive(),
  payload: StageMessageInputSchema,
});

export const BotReplyFileJsonBodySchema = z.object({
  chatId: z.number().int().positive(),
  filePath: z.string().min(1),
  kind: z.enum(["document", "photo"]).optional(),
  caption: z.string().optional(),
  silent: z.boolean().optional(),
  replyToMessageId: z.number().int().positive().optional(),
  inlineButtons: InlineButtonsRowsSchema.optional(),
});

export const BotEditBodySchema = z.object({
  chatId: z.number().int().positive(),
  telegramMessageId: z.number().int().positive(),
  payload: StageMessageInputSchema,
});

export const BotDeleteBodySchema = z.object({
  chatId: z.number().int().positive(),
  telegramMessageId: z.number().int().positive(),
});

export const BotClearButtonsBodySchema = z.object({
  chatId: z.number().int().positive(),
  telegramMessageId: z.number().int().positive(),
});

export const BotRefreshKeyboardBodySchema = z.object({
  chatId: z.number().int().positive(),
  text: z.string().optional(),
  user: z
    .object({
      id: z.number().int().positive(),
      is_bot: z.boolean(),
      first_name: z.string(),
      last_name: z.string().optional(),
      username: z.string().optional(),
    })
    .nullable()
    .optional(),
});

export const BotCallbackAnswerBodySchema = z.object({
  text: z.string().optional(),
  showAlert: z.boolean().optional(),
});

export const BotFlowAskBodySchema = z.object({
  chatId: z.number().int().positive(),
  question: z.string().min(1),
  buttons: z.array(z.union([z.string(), PromptButtonSchema])).optional(),
  timeoutMs: z.number().int().positive().optional(),
  ttlMs: z.number().int().positive().optional(),
  allowUnreplied: z.boolean().optional(),
  editOnClose: z.boolean().optional(),
  source: z.string().optional(),
  silent: z.boolean().optional(),
  correlationId: z.string().optional(),
  sensitive: z.boolean().optional(),
});

export const BotFlowStartBodySchema = z.object({
  chatId: z.number().int().positive(),
  question: z.string().min(1),
  buttons: z.array(z.union([z.string(), PromptButtonSchema])).optional(),
  ttlMs: z.number().int().positive().optional(),
  allowUnreplied: z.boolean().optional(),
  editOnClose: z.boolean().optional(),
  source: z.string().optional(),
  silent: z.boolean().optional(),
  correlationId: z.string().optional(),
  sensitive: z.boolean().optional(),
});

export const BotFlowWaitBodySchema = z.object({
  timeoutMs: z.number().int().positive().optional(),
});

export const BotFlowFinalizeBodySchema = z.object({
  reason: z.enum(["cancelled", "timed_out"]),
});

export const UserStatePutBodySchema = z.object({
  value: z.unknown(),
});
