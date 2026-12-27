import type { BotExtensionInput } from "../bot/builder.js";
import type { InlineButtonSpec } from "../bot/buttons.js";
import type { ConnectBotOptions, ConnectedBot } from "../bot/remote-client.js";
import type { Logger } from "../core/logger.js";
import type { ReplyMatcher } from "../core/matchers.js";
import type {
  AlertLevel,
  AskResult,
  MessageDirection,
  MessageRecord,
  OnMismatchMode,
  OversizeMode,
  PromptButton,
  PromptRecord,
  PromptStatus,
  PulsegramConfigInput,
  ReceiverRecord,
  ReceiverTarget,
} from "../core/types.js";
import type { HubStatusSnapshot, Unsubscribe } from "../hub/events.js";
import type { TelegramParseMode } from "../telegram/types.js";

export type ButtonInput = string | PromptButton;

export type SdkFileInput =
  | string
  | {
      readonly path: string;
      readonly filename?: string | undefined;
      readonly mimeType?: string | undefined;
    }
  | {
      readonly buffer: Buffer;
      readonly filename: string;
      readonly mimeType?: string | undefined;
    };

export type DeliveryChannel = "hub" | "direct";

export type PulsegramMode = "auto" | "hub" | "direct";

export interface PulsegramClientConfig extends PulsegramConfigInput {
  readonly mode?: PulsegramMode | undefined;
  readonly autoSpawnDaemon?: boolean | undefined;
  readonly fallbackToDirect?: boolean | undefined;
  readonly cliEntryPath?: string | undefined;
  readonly defaultSource?: string | undefined;
  readonly logger?: Logger | undefined;
}

export interface SendOptions {
  readonly to: ReceiverTarget;
  readonly level?: AlertLevel | undefined;
  readonly title?: string | undefined;
  readonly source?: string | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
  readonly silent?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly dedupeKey?: string | undefined;
  readonly cooldownMs?: number | undefined;
  readonly buttons?: readonly ButtonInput[] | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly oversizeMode?: OversizeMode | undefined;
  readonly oversizeFilename?: string | undefined;
  readonly replyToMessageId?: number | undefined;
}

export interface NotifyOptions extends SendOptions {
  readonly text: string;
}

export interface BroadcastOptions extends Omit<SendOptions, "to"> {
  readonly to?: readonly ReceiverTarget[] | undefined;
  readonly all?: boolean | undefined;
}

export interface SendFileOptions {
  readonly to: ReceiverTarget;
  readonly kind?: "photo" | "document" | undefined;
  readonly caption?: string | undefined;
  readonly level?: AlertLevel | undefined;
  readonly source?: string | undefined;
  readonly silent?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly dedupeKey?: string | undefined;
  readonly cooldownMs?: number | undefined;
  readonly buttons?: readonly ButtonInput[] | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly replyToMessageId?: number | undefined;
}

export interface BroadcastFileOptions extends Omit<SendFileOptions, "to"> {
  readonly to?: readonly ReceiverTarget[] | undefined;
  readonly all?: boolean | undefined;
}

export interface BroadcastItemResult {
  readonly chatId: number;
  readonly messageId: string | null;
  readonly telegramMessageId: number | null;
  readonly promptId: string | null;
  readonly shortId: string | null;
  readonly suppressed: boolean;
  readonly suppressedCount: number;
  readonly muted: boolean;
  readonly error?: string | undefined;
}

export interface BroadcastResult {
  readonly results: readonly BroadcastItemResult[];
  readonly total: number;
  readonly deliveredCount: number;
  readonly mutedCount: number;
  readonly suppressedCount: number;
  readonly failedCount: number;
  readonly deliveredVia: DeliveryChannel;
}

export interface EditOptions {
  readonly to: ReceiverTarget;
  readonly parseMode?: TelegramParseMode | null | undefined;
  readonly inlineButtons?: readonly (readonly InlineButtonSpec[])[] | undefined;
}

export interface DeleteOptions {
  readonly to: ReceiverTarget;
}

export interface WaitOptions {
  readonly to?: ReceiverTarget | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly match?: ReplyMatcher | undefined;
  readonly caseSensitive?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AskOptions {
  readonly to: ReceiverTarget;
  readonly buttons?: readonly ButtonInput[] | undefined;
  readonly match?: ReplyMatcher | undefined;
  readonly caseSensitive?: boolean | undefined;
  readonly onMismatch?: OnMismatchMode | undefined;
  readonly maxReprompts?: number | undefined;
  readonly repromptMessage?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly source?: string | undefined;
  readonly silent?: boolean | undefined;
  readonly correlationId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface GetMessagesOptions {
  readonly to?: ReceiverTarget | undefined;
  readonly direction?: MessageDirection | undefined;
  readonly limit?: number | undefined;
  readonly sinceMs?: number | undefined;
}

export interface ListPromptsOptions {
  readonly to?: ReceiverTarget | undefined;
  readonly status?: PromptStatus | undefined;
  readonly limit?: number | undefined;
}

export interface SubscribeHandlers {
  readonly onPromptUpdated?: ((prompt: PromptRecord) => void) | undefined;
  readonly onMessageReceived?: ((message: MessageRecord) => void) | undefined;
  readonly onStatusChanged?: ((status: HubStatusSnapshot) => void) | undefined;
  readonly onReceiverRegistered?:
    | ((receiver: ReceiverRecord) => void)
    | undefined;
  readonly onReceiverRemoved?:
    | ((event: { readonly userId: number }) => void)
    | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

export interface HubStatusResponse extends HubStatusSnapshot {
  readonly ok: boolean;
  readonly uptimeMs: number;
  readonly version: string;
}

export interface DownloadedFile {
  readonly data: Buffer;
  readonly filePath: string;
}

export interface CancelAllPromptsResult {
  readonly cancelledCount: number;
  readonly prompts: readonly PromptRecord[];
}

export interface RemoveReceiverResponse {
  readonly removed: boolean;
  readonly receiver: ReceiverRecord;
}

export interface MessageHandle {
  readonly chatId: number;
  readonly id: string | null;
  readonly telegramMessageId: number | null;
  readonly promptId: string | null;
  readonly shortId: string | null;
  readonly suppressed: boolean;
  readonly suppressedCount: number;
  readonly muted: boolean;
  readonly deliveredVia: DeliveryChannel;
  readonly edit: (
    text: string,
    options?: Omit<EditOptions, "to">
  ) => Promise<void>;
  readonly delete: () => Promise<void>;
  readonly waitForReply: (options?: WaitOptions) => Promise<AskResult>;
  readonly getReplies: (options?: {
    readonly allowUnreplied?: boolean | undefined;
  }) => Promise<MessageRecord[]>;
}

export interface PulsegramClient {
  readonly notify: (options: NotifyOptions) => Promise<MessageHandle>;
  readonly send: (text: string, options: SendOptions) => Promise<MessageHandle>;
  readonly broadcast: (
    text: string,
    options: BroadcastOptions
  ) => Promise<BroadcastResult>;
  readonly sendFile: (
    file: SdkFileInput,
    options: SendFileOptions
  ) => Promise<MessageHandle>;
  readonly broadcastFile: (
    file: SdkFileInput,
    options: BroadcastFileOptions
  ) => Promise<BroadcastResult>;
  readonly ask: (question: string, options: AskOptions) => Promise<AskResult>;
  readonly waitForReply: (
    target: string | number,
    options?: WaitOptions
  ) => Promise<AskResult>;
  readonly getReplies: (
    telegramMessageId: number,
    options?: {
      readonly to?: ReceiverTarget | undefined;
      readonly allowUnreplied?: boolean | undefined;
    }
  ) => Promise<MessageRecord[]>;
  readonly getMessages: (
    filter?: GetMessagesOptions
  ) => Promise<MessageRecord[]>;
  readonly editMessage: (
    telegramMessageId: number,
    text: string,
    options: EditOptions
  ) => Promise<void>;
  readonly deleteMessage: (
    telegramMessageId: number,
    options: DeleteOptions
  ) => Promise<void>;
  readonly listPrompts: (
    filter?: ListPromptsOptions
  ) => Promise<PromptRecord[]>;
  readonly cancelPrompt: (promptId: string) => Promise<PromptRecord>;
  readonly cancelAllPrompts: (options?: {
    readonly to?: ReceiverTarget | undefined;
  }) => Promise<CancelAllPromptsResult>;
  readonly listReceivers: () => Promise<ReceiverRecord[]>;
  readonly removeReceiver: (
    target: ReceiverTarget
  ) => Promise<RemoveReceiverResponse>;
  readonly downloadFile: (fileId: string) => Promise<DownloadedFile>;
  readonly getStatus: () => Promise<HubStatusResponse>;
  readonly subscribe: (
    handlers: SubscribeHandlers,
    signal?: AbortSignal
  ) => Unsubscribe;
  readonly attachBot: (
    bot: BotExtensionInput,
    options?: Omit<ConnectBotOptions, "hubUrl" | "hubSecret" | "dataDir">
  ) => Promise<ConnectedBot>;
}
