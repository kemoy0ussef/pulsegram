import type { Logger } from "../core/logger.js";
import type {
  AskResult,
  ReceiverRecord,
  ReceiverTarget,
} from "../core/types.js";
import type {
  AskOptions,
  BroadcastOptions,
  BroadcastResult,
  HubStatusResponse,
  MessageHandle,
  RemoveReceiverResponse,
  SdkFileInput,
  SendOptions,
} from "../sdk/types.js";
import type {
  ReplyKeyboardMarkup,
  TelegramCallbackQuery,
  TelegramMessage,
  TelegramUser,
} from "../telegram/types.js";
import type { InlineButtonSpec } from "./buttons.js";

export type BuiltinMenuButtonId =
  | "mute"
  | "unmute"
  | "status"
  | "subscribers"
  | "password"
  | "leave";

export type BotAccessLevel = "registered" | "admin" | "unregistered" | "any";

export type HandlerConcurrencyPolicy =
  | "cancel-previous"
  | "ignore"
  | "parallel";

export type StageMessageMode = "replace" | "before" | "after";

export type RegistrationMode = "password" | "open";

export type BotMenuButtonPlacement = "top" | "bottom";

export interface BotMessagePayload {
  readonly text?: string | undefined;
  readonly html?: string | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
  readonly silent?: boolean | undefined;
  readonly replyKeyboard?:
    | ReplyKeyboardMarkup
    | { readonly remove: true }
    | undefined;
}

export type StageMessageInput = string | BotMessagePayload;

export type StageMessageResult =
  | StageMessageInput
  | readonly StageMessageInput[]
  | null
  | undefined;

export type StageMessageFn<TCtx> =
  | ((ctx: TCtx) => StageMessageResult | Promise<StageMessageResult>)
  | ((ctx: TCtx) => void)
  | ((ctx: TCtx) => Promise<void>);

export type StageHookConfig<TCtx> =
  | StageMessageInput
  | StageMessageFn<TCtx>
  | {
      readonly mode?: StageMessageMode | undefined;
      readonly message?: StageMessageInput | StageMessageFn<TCtx> | undefined;
      readonly handler?: ((ctx: TCtx) => unknown) | undefined;
    };

export type BeforeRegisterDecision =
  | { readonly action: "allow"; readonly skipPassword?: boolean | undefined }
  | {
      readonly action: "deny";
      readonly message?: StageMessageInput | undefined;
    }
  | {
      readonly action: "require_password";
      readonly promptMessage?: StageMessageInput | undefined;
      readonly ignoreStartPayload?: boolean | undefined;
    }
  | { readonly action: "handled" };

export type BeforeFinalizeDecision =
  | { readonly action: "allow" }
  | {
      readonly action: "deny";
      readonly message?: StageMessageInput | undefined;
    };

export interface BotUserState {
  readonly get: (key: string) => Promise<unknown>;
  readonly set: (key: string, value: unknown) => Promise<void>;
  readonly delete: (key: string) => Promise<boolean>;
  readonly getAll: () => Promise<Record<string, unknown>>;
  readonly clear: () => Promise<number>;
}

export interface BotAskOptions extends Omit<AskOptions, "to"> {
  readonly validate?:
    | ((answer: AskResult) => true | string | Promise<true | string>)
    | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly sensitive?: boolean | undefined;
}

export interface BotVisibilityContext {
  readonly chatId: number;
  readonly user: TelegramUser | null;
  readonly receiver: ReceiverRecord | null;
  readonly isRegistered: boolean;
  readonly isAdmin: boolean;
  readonly state: BotUserState;
}

export type MenuButtonVisibility =
  | "all"
  | "subscriber"
  | "admin"
  | "unregistered"
  | ((ctx: BotVisibilityContext) => boolean | Promise<boolean>);

export interface BotReplyFileOptions {
  readonly kind?: "photo" | "document" | undefined;
  readonly caption?: string | undefined;
  readonly silent?: boolean | undefined;
  readonly replyToMessageId?: number | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
}

export interface BotContext {
  readonly chatId: number;
  readonly user: TelegramUser | null;
  readonly receiver: ReceiverRecord | null;
  readonly isRegistered: boolean;
  readonly isAdmin: boolean;
  readonly signal: AbortSignal;
  readonly locals: Record<string, unknown>;
  readonly state: BotUserState;
  readonly logger: Logger;
  readonly reply: (input: StageMessageInput) => Promise<number | null>;
  readonly replyHtml: (
    html: string,
    options?: Omit<BotMessagePayload, "text" | "html">
  ) => Promise<number | null>;
  readonly replyFile: (
    file: SdkFileInput,
    options?: BotReplyFileOptions
  ) => Promise<number | null>;
  readonly editMessage: (
    telegramMessageId: number,
    input: StageMessageInput
  ) => Promise<void>;
  readonly deleteMessage: (telegramMessageId: number) => Promise<void>;
  readonly refreshKeyboard: (text?: string) => Promise<number | null>;
  readonly ask: (
    question: string,
    options?: BotAskOptions
  ) => Promise<AskResult>;
  readonly send: (text: string, options: SendOptions) => Promise<MessageHandle>;
  readonly broadcast: (
    text: string,
    options: BroadcastOptions
  ) => Promise<BroadcastResult>;
  readonly listReceivers: () => Promise<ReceiverRecord[]>;
  readonly removeReceiver: (
    target: ReceiverTarget
  ) => Promise<RemoveReceiverResponse>;
  readonly getStatus: () => Promise<HubStatusResponse>;
}

export interface BotStartContext extends BotContext {
  readonly message: TelegramMessage;
  readonly startPayload: string | undefined;
}

export interface BotRegistrationContext extends BotContext {
  readonly message: TelegramMessage;
  readonly receiver: ReceiverRecord;
}

export interface BotCommandContext extends BotContext {
  readonly message: TelegramMessage;
  readonly command: string;
  readonly args: string;
  readonly fromButton: boolean;
}

export interface BotCallbackContext extends BotContext {
  readonly callbackQuery: TelegramCallbackQuery;
  readonly actionId: string;
  readonly payload: string | undefined;
  readonly answer: (
    toast?: string,
    options?: { readonly showAlert?: boolean | undefined }
  ) => Promise<void>;
  readonly edit: (input: StageMessageInput) => Promise<void>;
  readonly clearButtons: () => Promise<void>;
  readonly deleteSourceMessage: () => Promise<void>;
}

export interface BotMessageContext extends BotContext {
  readonly message: TelegramMessage;
  readonly text: string;
}

export interface BotLeaveContext extends BotContext {
  readonly reason: "self" | "admin";
  readonly removedByAdminId?: number | undefined;
}

export interface BotMenuButtonDefinition {
  readonly id: string;
  readonly label: string;
  readonly visibility?: MenuButtonVisibility | undefined;
  readonly placement?: BotMenuButtonPlacement | undefined;
  readonly row?: number | undefined;
  readonly order?: number | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
  readonly handler: (ctx: BotCommandContext) => unknown;
}

export interface BotCommandDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly access?: BotAccessLevel | undefined;
  readonly showInMenu?: boolean | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
  readonly handler: (ctx: BotCommandContext) => unknown;
}

export interface BotActionDefinition {
  readonly id: string;
  readonly access?: BotAccessLevel | undefined;
  readonly concurrency?: HandlerConcurrencyPolicy | undefined;
  readonly handler: (ctx: BotCallbackContext) => unknown;
}

export interface BotKeyboardBuiltinItem {
  readonly id: BuiltinMenuButtonId;
  readonly label: string;
}

export type BotKeyboardLayoutRow = readonly (
  | string
  | { readonly text: string }
)[];

export interface BotKeyboardConfig {
  readonly hideBuiltins?: readonly BuiltinMenuButtonId[] | undefined;
  readonly builtinLabels?:
    | Partial<Readonly<Record<BuiltinMenuButtonId, string>>>
    | undefined;
  readonly inputFieldPlaceholder?: string | undefined;
  readonly unregisteredKeyboard?: readonly BotKeyboardLayoutRow[] | undefined;
  readonly layout?:
    | ((
        ctx: BotVisibilityContext,
        builtins: Readonly<Record<BuiltinMenuButtonId, BotKeyboardBuiltinItem>>
      ) =>
        | readonly BotKeyboardLayoutRow[]
        | Promise<readonly BotKeyboardLayoutRow[]>)
    | undefined;
}

export interface BotStagesConfig {
  readonly beforeRegisterPrompt?: StageHookConfig<BotStartContext> | undefined;
  readonly unregisteredMessage?: StageHookConfig<BotMessageContext> | undefined;
  readonly invalidPassword?: StageHookConfig<BotMessageContext> | undefined;
  readonly passwordLockout?: StageHookConfig<BotMessageContext> | undefined;
  readonly afterRegister?: StageHookConfig<BotRegistrationContext> | undefined;
  readonly alreadyRegistered?: StageHookConfig<BotStartContext> | undefined;
  readonly help?: StageHookConfig<BotCommandContext> | undefined;
  readonly leave?: StageHookConfig<BotLeaveContext> | undefined;
  readonly removedByAdmin?: StageHookConfig<BotLeaveContext> | undefined;
  readonly unknownCommand?: StageHookConfig<BotCommandContext> | undefined;
}

export interface BotRegistrationConfig {
  readonly mode?: RegistrationMode | undefined;
  readonly beforeRegister?:
    | ((
        ctx: BotStartContext
      ) => BeforeRegisterDecision | Promise<BeforeRegisterDecision>)
    | undefined;
  readonly beforeFinalizeRegister?:
    | ((
        ctx: BotStartContext
      ) => BeforeFinalizeDecision | Promise<BeforeFinalizeDecision>)
    | undefined;
}

export interface BotCopyOverrides {
  readonly startCommandDescription?: string | undefined;
  readonly inputFieldPlaceholder?: string | undefined;
  readonly oversizeDocumentCaption?: string | undefined;
  readonly buttons?:
    | Readonly<{
        readonly refresh?: string | undefined;
        readonly cancelAll?: string | undefined;
        readonly unmuteNow?: string | undefined;
        readonly confirmLeave?: string | undefined;
        readonly confirmRemove?: string | undefined;
        readonly cancel?: string | undefined;
      }>
    | undefined;
  readonly toasts?:
    | Readonly<{
        readonly adminOnly?: string | undefined;
        readonly subscribersRefreshed?: string | undefined;
        readonly subscriberNotFound?: string | undefined;
        readonly subscriberAlreadyRemoved?: string | undefined;
        readonly promptAlreadyClosed?: string | undefined;
        readonly cancelled?: string | undefined;
        readonly statusRefreshed?: string | undefined;
        readonly pendingRefreshed?: string | undefined;
        readonly invalidDuration?: string | undefined;
        readonly unmuted?: string | undefined;
        readonly unregistered?: string | undefined;
        readonly unrecognizedButton?: string | undefined;
        readonly promptInactive?: string | undefined;
      }>
    | undefined;
  readonly messages?:
    | Readonly<{
        readonly helpHtml?: string | undefined;
        readonly pendingEmptyHtml?: string | undefined;
        readonly mutePromptLine?: string | undefined;
        readonly unmutedHtml?: string | undefined;
        readonly historyEmptyHtml?: string | undefined;
        readonly leaveConfirmHtml?: string | undefined;
        readonly leaveCancelledHtml?: string | undefined;
        readonly leaveDoneCommandHtml?: string | undefined;
        readonly leaveDoneCallbackEditHtml?: string | undefined;
        readonly leaveDoneCallbackFollowUpHtml?: string | undefined;
        readonly adminOnlyHtml?: string | undefined;
        readonly subscribersEmptyHtml?: string | undefined;
        readonly removedByAdminNoticeHtml?: string | undefined;
        readonly passwordPromptHtml?: string | undefined;
        readonly passwordUpdatedEditHtml?: string | undefined;
        readonly passwordUpdatedMessageHtml?: string | undefined;
        readonly passwordCancelledHtml?: string | undefined;
        readonly passwordExpiredHtml?: string | undefined;
        readonly passwordEmptyHtml?: string | undefined;
        readonly registrationWelcomeHtml?: string | undefined;
        readonly registrationInvalidPasswordHtml?: string | undefined;
      }>
    | undefined;
}

export type BotMiddleware = (
  ctx: BotContext,
  next: () => Promise<void>
) => void | Promise<void>;

export type BotErrorHandler = (
  error: unknown,
  ctx: BotContext
) => void | Promise<void>;

export interface BotExtension {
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
}
