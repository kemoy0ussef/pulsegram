export type AlertLevel = "info" | "success" | "warn" | "error" | "critical";

export type PromptStatus = "pending" | "answered" | "timed_out" | "cancelled";

export type AnswerSource = "button" | "reply" | "unreplied";

export type MessageDirection = "outbound" | "inbound";

export type OnMismatchMode = "resolve" | "reprompt";

export type OversizeMode = "chunk" | "document";

export interface PromptButton {
  readonly label: string;
  readonly value: string;
}

export interface MessageAttachment {
  readonly fileId: string;
  readonly fileName?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly size?: number | undefined;
  readonly type: "photo" | "document" | "audio" | "voice" | "video" | "other";
}

export interface MessageRecord {
  readonly id: string;
  readonly direction: MessageDirection;
  readonly telegramMessageId: number | null;
  readonly chatId: number;
  readonly replyToMessageId: number | null;
  readonly text: string | null;
  readonly parseMode: string | null;
  readonly severity: AlertLevel | null;
  readonly source: string | null;
  readonly title: string | null;
  readonly fields: Readonly<Record<string, string>> | null;
  readonly attachments: readonly MessageAttachment[] | null;
  readonly promptId: string | null;
  readonly silent: boolean;
  readonly suppressedCount: number;
  readonly createdAt: number;
}

export interface PromptRecord {
  readonly id: string;
  readonly shortId: string;
  readonly telegramMessageId: number | null;
  readonly chatId: number;
  readonly status: PromptStatus;
  readonly text: string;
  readonly source: string | null;
  readonly options: readonly PromptButton[] | null;
  readonly allowUnreplied: boolean;
  readonly correlationId: string | null;
  readonly answerText: string | null;
  readonly answerValue: string | null;
  readonly answerSource: AnswerSource | null;
  readonly answerMessageId: number | null;
  readonly answeredAt: number | null;
  readonly expiresAt: number | null;
  readonly editOnClose: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AskResult {
  readonly status: PromptStatus;
  readonly promptId: string;
  readonly telegramMessageId: number | null;
  readonly matched: boolean;
  readonly text: string | null;
  readonly value: string | null;
  readonly source: AnswerSource | null;
  readonly answerMessageId: number | null;
  readonly answeredAt: number | null;
}

export type ReceiverTarget = number | string;

export interface ReceiverRecord {
  readonly userId: number;
  readonly username: string | null;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly registeredAt: number;
  readonly mutedUntil: number | null;
}

export interface RegistrationAttempt {
  readonly userId: number;
  readonly awaitingPassword: boolean;
  readonly failedCount: number;
  readonly lockedUntilMs: number | null;
  readonly updatedAt: number;
}

export interface PulsegramFileConfig {
  readonly botToken?: string | undefined;
  readonly registrationPasswordHash?: string | undefined;
  readonly adminUserId?: number | undefined;
  readonly hubHost?: string | undefined;
  readonly hubPort?: number | undefined;
  readonly hubUrl?: string | undefined;
  readonly hubSecret?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
}

export interface PulsegramConfigInput {
  readonly botToken?: string | undefined;
  readonly registrationPassword?: string | undefined;
  readonly registrationPasswordHash?: string | undefined;
  readonly adminUserId?: number | undefined;
  readonly hubHost?: string | undefined;
  readonly hubPort?: number | undefined;
  readonly hubUrl?: string | undefined;
  readonly hubSecret?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly loadDotEnv?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface ResolvedPulsegramConfig {
  readonly botToken: string;
  readonly registrationPassword: string | undefined;
  readonly registrationPasswordHash: string | undefined;
  readonly adminUserId: number | undefined;
  readonly hubHost: string;
  readonly hubPort: number;
  readonly hubUrl: string;
  readonly hubSecret: string | undefined;
  readonly dataDir: string;
  readonly apiBaseUrl: string;
  readonly isLocalHub: boolean;
}
