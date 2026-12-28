import { randomBytes, randomUUID } from "node:crypto";

import { createValidationError } from "../core/errors.js";
import type {
  AlertLevel,
  AnswerSource,
  MessageAttachment,
  MessageDirection,
  MessageRecord,
  PromptButton,
  PromptRecord,
  PromptStatus,
  ReceiverRecord,
  ReceiverTarget,
  RegistrationAttempt,
} from "../core/types.js";
import type { PulsegramDatabase } from "./database.js";

const BASE62_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const generateShortId = (length = 8): string => {
  const bytes = randomBytes(length);
  let out = "";
  for (const byte of bytes) {
    out += BASE62_ALPHABET[byte % BASE62_ALPHABET.length] ?? "0";
  }
  return out;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const strOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const numOrNull = (value: unknown): number | null =>
  typeof value === "number" ? value : null;

const numOrZero = (value: unknown): number =>
  typeof value === "number" ? value : 0;

const parseRawJson = (raw: unknown): unknown => {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const parseFieldsJson = (raw: unknown): Record<string, string> | null => {
  const parsed = parseRawJson(raw);
  if (!isRecord(parsed)) {
    return null;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
};

const parseAttachmentType = (
  value: unknown
): MessageAttachment["type"] | null => {
  if (
    value === "photo" ||
    value === "document" ||
    value === "audio" ||
    value === "voice" ||
    value === "video" ||
    value === "other"
  ) {
    return value;
  }
  return null;
};

const parseAttachmentsJson = (raw: unknown): MessageAttachment[] | null => {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) {
    return null;
  }
  const result: MessageAttachment[] = [];
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.fileId !== "string") {
      continue;
    }
    const type = parseAttachmentType(item.type);
    if (type === null) {
      continue;
    }
    result.push({
      fileId: item.fileId,
      type,
      fileName: typeof item.fileName === "string" ? item.fileName : undefined,
      mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined,
      size: typeof item.size === "number" ? item.size : undefined,
    });
  }
  return result;
};

const parseButtonsJson = (raw: unknown): PromptButton[] | null => {
  const parsed = parseRawJson(raw);
  if (!Array.isArray(parsed)) {
    return null;
  }
  const result: PromptButton[] = [];
  for (const item of parsed) {
    if (
      isRecord(item) &&
      typeof item.label === "string" &&
      typeof item.value === "string"
    ) {
      result.push({ label: item.label, value: item.value });
    }
  }
  return result;
};

const parseAlertLevel = (value: unknown): AlertLevel | null => {
  if (
    value === "info" ||
    value === "success" ||
    value === "warn" ||
    value === "error" ||
    value === "critical"
  ) {
    return value;
  }
  return null;
};

const parseDirection = (value: unknown): MessageDirection =>
  value === "inbound" ? "inbound" : "outbound";

const parsePromptStatus = (value: unknown): PromptStatus => {
  if (
    value === "pending" ||
    value === "answered" ||
    value === "timed_out" ||
    value === "cancelled"
  ) {
    return value;
  }
  return "pending";
};

const parseAnswerSource = (value: unknown): AnswerSource | null => {
  if (value === "button" || value === "reply" || value === "unreplied") {
    return value;
  }
  return null;
};

const mapMessageRow = (row: unknown): MessageRecord | null => {
  if (!isRecord(row) || typeof row.id !== "string") {
    return null;
  }
  return {
    id: row.id,
    direction: parseDirection(row.direction),
    telegramMessageId: numOrNull(row.telegram_message_id),
    chatId: numOrZero(row.chat_id),
    replyToMessageId: numOrNull(row.reply_to_message_id),
    text: strOrNull(row.text),
    parseMode: strOrNull(row.parse_mode),
    severity: parseAlertLevel(row.severity),
    source: strOrNull(row.source),
    title: strOrNull(row.title),
    fields: parseFieldsJson(row.fields_json),
    attachments: parseAttachmentsJson(row.attachments_json),
    promptId: strOrNull(row.prompt_id),
    silent: row.silent === 1,
    suppressedCount: numOrZero(row.suppressed_count),
    createdAt: numOrZero(row.created_at),
  };
};

const mapPromptRow = (row: unknown): PromptRecord | null => {
  if (
    !isRecord(row) ||
    typeof row.id !== "string" ||
    typeof row.short_id !== "string"
  ) {
    return null;
  }
  return {
    id: row.id,
    shortId: row.short_id,
    telegramMessageId: numOrNull(row.telegram_message_id),
    chatId: numOrZero(row.chat_id),
    status: parsePromptStatus(row.status),
    text: typeof row.text === "string" ? row.text : "",
    source: strOrNull(row.source),
    options: parseButtonsJson(row.options_json),
    allowUnreplied: row.allow_unreplied === 1,
    correlationId: strOrNull(row.correlation_id),
    answerText: strOrNull(row.answer_text),
    answerValue: strOrNull(row.answer_value),
    answerSource: parseAnswerSource(row.answer_source),
    answerMessageId: numOrNull(row.answer_message_id),
    answeredAt: numOrNull(row.answered_at),
    expiresAt: numOrNull(row.expires_at),
    editOnClose: row.edit_on_close === 1,
    createdAt: numOrZero(row.created_at),
    updatedAt: numOrZero(row.updated_at),
  };
};

const mapReceiverRow = (row: unknown): ReceiverRecord | null => {
  if (!isRecord(row) || typeof row.user_id !== "number") {
    return null;
  }
  return {
    userId: row.user_id,
    username: strOrNull(row.username),
    firstName: strOrNull(row.first_name),
    lastName: strOrNull(row.last_name),
    registeredAt: numOrZero(row.registered_at),
    mutedUntil: numOrNull(row.muted_until_ms),
  };
};

const mapRegistrationAttemptRow = (
  row: unknown
): RegistrationAttempt | null => {
  if (!isRecord(row) || typeof row.user_id !== "number") {
    return null;
  }
  return {
    userId: row.user_id,
    awaitingPassword: row.awaiting_password === 1,
    failedCount: numOrZero(row.failed_count),
    lockedUntilMs: numOrNull(row.locked_until_ms),
    updatedAt: numOrZero(row.updated_at),
  };
};

const POSITIVE_INT_REGEX = /^\d+$/u;

export const MAX_USER_STATE_KEY_LENGTH = 128;
export const MAX_USER_STATE_VALUE_BYTES = 65_536;

const validateUserStateUserId = (userId: number): void => {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw createValidationError(
      `Invalid user state userId ${String(userId)}: must be a positive safe integer`
    );
  }
};

const normalizeUserStateKey = (key: string): string => {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    throw createValidationError("User state key must be non-empty");
  }
  if (trimmed.length > MAX_USER_STATE_KEY_LENGTH) {
    throw createValidationError(
      `User state key exceeds maximum length of ${String(MAX_USER_STATE_KEY_LENGTH)} characters`
    );
  }
  return trimmed;
};

const serializeUserStateValue = (value: unknown): string => {
  if (value === undefined) {
    throw createValidationError("User state value cannot be undefined");
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw createValidationError(
      `User state value could not be serialized to JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
  if (typeof serialized !== "string") {
    throw createValidationError("User state value must be JSON-serializable");
  }
  const byteLength = Buffer.byteLength(serialized, "utf-8");
  if (byteLength > MAX_USER_STATE_VALUE_BYTES) {
    throw createValidationError(
      `User state value exceeds maximum size of ${String(MAX_USER_STATE_VALUE_BYTES)} UTF-8 bytes (${String(byteLength)} bytes)`
    );
  }
  return serialized;
};

export interface InsertMessageInput {
  readonly id?: string | undefined;
  readonly direction: MessageDirection;
  readonly telegramMessageId?: number | null | undefined;
  readonly chatId: number;
  readonly replyToMessageId?: number | null | undefined;
  readonly text?: string | null | undefined;
  readonly parseMode?: string | null | undefined;
  readonly severity?: AlertLevel | null | undefined;
  readonly source?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly fields?: Readonly<Record<string, string>> | null | undefined;
  readonly attachments?: readonly MessageAttachment[] | null | undefined;
  readonly promptId?: string | null | undefined;
  readonly silent?: boolean | undefined;
  readonly suppressedCount?: number | undefined;
  readonly createdAt?: number | undefined;
}

export interface ListMessagesFilter {
  readonly chatId?: number | undefined;
  readonly direction?: MessageDirection | undefined;
  readonly limit?: number | undefined;
  readonly sinceMs?: number | undefined;
}

export interface UpsertReceiverInput {
  readonly userId: number;
  readonly username?: string | null | undefined;
  readonly firstName?: string | null | undefined;
  readonly lastName?: string | null | undefined;
  readonly registeredAt?: number | undefined;
}

export interface FailedPasswordResult {
  readonly failedCount: number;
  readonly lockedUntilMs: number | null;
}

export interface RemoveReceiverResult {
  readonly removed: boolean;
  readonly cancelledPrompts: PromptRecord[];
}

export interface CreatePromptInput {
  readonly id?: string | undefined;
  readonly shortId?: string | undefined;
  readonly telegramMessageId?: number | null | undefined;
  readonly chatId: number;
  readonly text: string;
  readonly source?: string | null | undefined;
  readonly options?: readonly PromptButton[] | null | undefined;
  readonly allowUnreplied?: boolean | undefined;
  readonly correlationId?: string | null | undefined;
  readonly expiresAt?: number | null | undefined;
  readonly editOnClose?: boolean | undefined;
  readonly createdAt?: number | undefined;
}

export interface AnswerPromptInput {
  readonly answerText: string | null;
  readonly answerValue: string | null;
  readonly answerSource: AnswerSource;
  readonly answerMessageId: number | null;
  readonly answeredAt?: number | undefined;
}

export interface DedupeCheckResult {
  readonly suppressed: boolean;
  readonly suppressedCount: number;
  readonly previousSuppressedCount: number;
}

export interface PulsegramRepositories {
  readonly getState: (key: string) => string | null;
  readonly setState: (key: string, value: string, nowMs?: number) => void;
  readonly deleteState: (key: string) => void;
  readonly getLastUpdateId: () => number | null;
  readonly setLastUpdateId: (updateId: number) => void;
  readonly upsertReceiver: (input: UpsertReceiverInput) => ReceiverRecord;
  readonly getReceiverById: (userId: number) => ReceiverRecord | null;
  readonly getReceiverByUsername: (username: string) => ReceiverRecord | null;
  readonly resolveReceiver: (target: ReceiverTarget) => ReceiverRecord | null;
  readonly isReceiverRegistered: (userId: number) => boolean;
  readonly listReceivers: () => ReceiverRecord[];
  readonly countReceivers: () => number;
  readonly removeReceiver: (
    userId: number,
    nowMs?: number
  ) => RemoveReceiverResult;
  readonly getReceiverMutedUntil: (userId: number) => number | null;
  readonly setReceiverMutedUntil: (
    userId: number,
    mutedUntilMs: number | null
  ) => void;
  readonly getRegistrationAttempt: (
    userId: number
  ) => RegistrationAttempt | null;
  readonly setAwaitingPassword: (
    userId: number,
    awaiting: boolean,
    nowMs?: number
  ) => void;
  readonly recordFailedPasswordAttempt: (
    userId: number,
    options?: {
      readonly maxFailures?: number | undefined;
      readonly lockoutMs?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ) => FailedPasswordResult;
  readonly clearRegistrationAttempt: (userId: number) => void;
  readonly checkAndRecordDedupe: (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs?: number
  ) => DedupeCheckResult;
  readonly checkDedupe: (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs?: number
  ) => DedupeCheckResult;
  readonly recordDedupeDelivered: (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs?: number
  ) => void;
  readonly insertMessage: (input: InsertMessageInput) => MessageRecord;
  readonly updateMessageText: (
    chatId: number,
    telegramMessageId: number,
    text: string
  ) => void;
  readonly deleteMessageByTelegramId: (
    chatId: number,
    telegramMessageId: number
  ) => void;
  readonly getMessageByTelegramId: (
    telegramMessageId: number,
    chatId?: number
  ) => MessageRecord | null;
  readonly listMessages: (filter?: ListMessagesFilter) => MessageRecord[];
  readonly findRepliesForMessage: (
    telegramMessageId: number,
    options?: {
      readonly chatId?: number | undefined;
      readonly allowUnreplied?: boolean | undefined;
    }
  ) => MessageRecord[];
  readonly createPrompt: (input: CreatePromptInput) => PromptRecord;
  readonly setPromptTelegramMessageId: (
    promptId: string,
    telegramMessageId: number
  ) => void;
  readonly updatePromptTextByTelegramMessageId: (
    chatId: number,
    telegramMessageId: number,
    text: string
  ) => void;
  readonly getPromptById: (id: string) => PromptRecord | null;
  readonly getPromptByShortId: (shortId: string) => PromptRecord | null;
  readonly getPromptByTelegramMessageId: (
    telegramMessageId: number,
    chatId: number
  ) => PromptRecord | null;
  readonly listPrompts: (filter?: {
    readonly chatId?: number | undefined;
    readonly status?: PromptStatus | undefined;
    readonly limit?: number | undefined;
  }) => PromptRecord[];
  readonly countPendingPrompts: (chatId?: number) => number;
  readonly listPendingUnrepliedPrompts: (chatId: number) => PromptRecord[];
  readonly answerPromptIfPending: (
    id: string,
    answer: AnswerPromptInput
  ) => PromptRecord | null;
  readonly cancelPromptIfPending: (
    id: string,
    options?: {
      readonly chatId?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ) => PromptRecord | null;
  readonly expirePromptIfPending: (
    id: string,
    options?: {
      readonly chatId?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ) => PromptRecord | null;
  readonly cancelAllPendingPrompts: (options?: {
    readonly chatId?: number | undefined;
    readonly nowMs?: number | undefined;
  }) => PromptRecord[];
  readonly deletePrompt: (id: string) => void;
  readonly expireDuePrompts: (nowMs?: number) => PromptRecord[];
  readonly getUserState: (userId: number, key: string) => unknown;
  readonly setUserState: (
    userId: number,
    key: string,
    value: unknown,
    nowMs?: number
  ) => void;
  readonly deleteUserState: (userId: number, key: string) => boolean;
  readonly getAllUserState: (userId: number) => Record<string, unknown>;
  readonly clearUserState: (userId: number) => number;
}

export const createRepositories = (
  database: PulsegramDatabase
): PulsegramRepositories => {
  const { db, transaction } = database;

  const getState = (key: string): string | null => {
    const row = db
      .prepare("SELECT value FROM bot_state WHERE key = ?")
      .get(key);
    return isRecord(row) && typeof row.value === "string" ? row.value : null;
  };

  const setState = (
    key: string,
    value: string,
    nowMs: number = Date.now()
  ): void => {
    db.prepare(
      `INSERT INTO bot_state (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, value, nowMs);
  };

  const deleteState = (key: string): void => {
    db.prepare("DELETE FROM bot_state WHERE key = ?").run(key);
  };

  const getLastUpdateId = (): number | null => {
    const raw = getState("last_update_id");
    if (raw === null) {
      return null;
    }
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  };

  const setLastUpdateId = (updateId: number): void => {
    setState("last_update_id", String(updateId));
  };

  const getReceiverById = (userId: number): ReceiverRecord | null => {
    const row = db
      .prepare("SELECT * FROM receivers WHERE user_id = ?")
      .get(userId);
    return mapReceiverRow(row);
  };

  const getReceiverByUsername = (username: string): ReceiverRecord | null => {
    const normalized = username.trim().replace(/^@+/u, "");
    if (normalized.length === 0) {
      return null;
    }
    const row = db
      .prepare(
        "SELECT * FROM receivers WHERE username IS NOT NULL AND LOWER(username) = LOWER(?) LIMIT 1"
      )
      .get(normalized);
    return mapReceiverRow(row);
  };

  const resolveReceiver = (target: ReceiverTarget): ReceiverRecord | null => {
    if (typeof target === "number") {
      if (!Number.isSafeInteger(target) || target <= 0) {
        return null;
      }
      return getReceiverById(target);
    }
    const trimmed = target.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (POSITIVE_INT_REGEX.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return getReceiverById(parsed);
      }
      return null;
    }
    return getReceiverByUsername(trimmed);
  };

  const isReceiverRegistered = (userId: number): boolean =>
    getReceiverById(userId) !== null;

  const upsertReceiver = (input: UpsertReceiverInput): ReceiverRecord => {
    const registeredAt = input.registeredAt ?? Date.now();
    const normalizedUsername =
      input.username === undefined || input.username === null
        ? null
        : input.username.trim().replace(/^@+/u, "") || null;
    db.prepare(
      `INSERT INTO receivers (user_id, username, first_name, last_name, registered_at, muted_until_ms)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(user_id) DO UPDATE SET
         username = excluded.username,
         first_name = excluded.first_name,
         last_name = excluded.last_name`
    ).run(
      input.userId,
      normalizedUsername,
      input.firstName ?? null,
      input.lastName ?? null,
      registeredAt
    );
    const saved = getReceiverById(input.userId);
    if (saved === null) {
      throw new Error(`Failed to read back receiver ${String(input.userId)}`);
    }
    return saved;
  };

  const listReceivers = (): ReceiverRecord[] => {
    const rows = db
      .prepare("SELECT * FROM receivers ORDER BY registered_at ASC")
      .all();
    const result: ReceiverRecord[] = [];
    for (const row of rows) {
      const mapped = mapReceiverRow(row);
      if (mapped !== null) {
        result.push(mapped);
      }
    }
    return result;
  };

  const countReceivers = (): number => {
    const row = db.prepare("SELECT COUNT(*) AS count FROM receivers").get();
    return isRecord(row) && typeof row.count === "number" ? row.count : 0;
  };

  const getReceiverMutedUntil = (userId: number): number | null => {
    const row = db
      .prepare("SELECT muted_until_ms FROM receivers WHERE user_id = ?")
      .get(userId);
    return isRecord(row) ? numOrNull(row.muted_until_ms) : null;
  };

  const setReceiverMutedUntil = (
    userId: number,
    mutedUntilMs: number | null
  ): void => {
    db.prepare("UPDATE receivers SET muted_until_ms = ? WHERE user_id = ?").run(
      mutedUntilMs,
      userId
    );
  };

  const getRegistrationAttempt = (
    userId: number
  ): RegistrationAttempt | null => {
    const row = db
      .prepare("SELECT * FROM registration_attempts WHERE user_id = ?")
      .get(userId);
    return mapRegistrationAttemptRow(row);
  };

  const setAwaitingPassword = (
    userId: number,
    awaiting: boolean,
    nowMs: number = Date.now()
  ): void => {
    db.prepare(
      `INSERT INTO registration_attempts (user_id, awaiting_password, failed_count, locked_until_ms, updated_at)
       VALUES (?, ?, 0, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         awaiting_password = excluded.awaiting_password,
         updated_at = excluded.updated_at`
    ).run(userId, awaiting ? 1 : 0, nowMs);
  };

  const recordFailedPasswordAttempt = (
    userId: number,
    options?: {
      readonly maxFailures?: number | undefined;
      readonly lockoutMs?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ): FailedPasswordResult =>
    transaction(() => {
      const maxFailures = options?.maxFailures ?? 5;
      const lockoutMs = options?.lockoutMs ?? 15 * 60_000;
      const nowMs = options?.nowMs ?? Date.now();
      const existing = getRegistrationAttempt(userId);
      const nextCount =
        existing !== null &&
        (existing.lockedUntilMs === null || existing.lockedUntilMs <= nowMs)
          ? existing.failedCount + 1
          : 1;
      const shouldLock = nextCount >= maxFailures;
      const lockedUntilMs = shouldLock ? nowMs + lockoutMs : null;
      let awaitingPassword = 0;
      if (!shouldLock && existing?.awaitingPassword === true) {
        awaitingPassword = 1;
      }

      db.prepare(
        `INSERT INTO registration_attempts (user_id, awaiting_password, failed_count, locked_until_ms, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           awaiting_password = excluded.awaiting_password,
           failed_count = excluded.failed_count,
           locked_until_ms = excluded.locked_until_ms,
           updated_at = excluded.updated_at`
      ).run(
        userId,
        awaitingPassword,
        shouldLock ? 0 : nextCount,
        lockedUntilMs,
        nowMs
      );

      return { failedCount: nextCount, lockedUntilMs };
    });

  const clearRegistrationAttempt = (userId: number): void => {
    db.prepare("DELETE FROM registration_attempts WHERE user_id = ?").run(
      userId
    );
  };

  const checkAndRecordDedupe = (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs: number = Date.now()
  ): DedupeCheckResult =>
    transaction(() => {
      const existing = db
        .prepare(
          "SELECT last_sent_at, cooldown_ms, suppressed_count FROM dedupe_state WHERE chat_id = ? AND dedupe_key = ?"
        )
        .get(chatId, dedupeKey);

      if (isRecord(existing)) {
        const lastSentAt = numOrZero(existing.last_sent_at);
        const activeCooldown =
          cooldownMs > 0 ? cooldownMs : numOrZero(existing.cooldown_ms);
        const currentSuppressed = numOrZero(existing.suppressed_count);

        if (nowMs - lastSentAt < activeCooldown) {
          const nextSuppressed = currentSuppressed + 1;
          db.prepare(
            "UPDATE dedupe_state SET suppressed_count = ? WHERE chat_id = ? AND dedupe_key = ?"
          ).run(nextSuppressed, chatId, dedupeKey);
          return {
            suppressed: true,
            suppressedCount: nextSuppressed,
            previousSuppressedCount: currentSuppressed,
          };
        }

        db.prepare(
          "UPDATE dedupe_state SET last_sent_at = ?, cooldown_ms = ?, suppressed_count = 0 WHERE chat_id = ? AND dedupe_key = ?"
        ).run(nowMs, cooldownMs, chatId, dedupeKey);
        return {
          suppressed: false,
          suppressedCount: 0,
          previousSuppressedCount: currentSuppressed,
        };
      }

      db.prepare(
        "INSERT INTO dedupe_state (chat_id, dedupe_key, last_sent_at, cooldown_ms, suppressed_count) VALUES (?, ?, ?, ?, 0)"
      ).run(chatId, dedupeKey, nowMs, cooldownMs);
      return {
        suppressed: false,
        suppressedCount: 0,
        previousSuppressedCount: 0,
      };
    });

  const checkDedupe = (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs: number = Date.now()
  ): DedupeCheckResult =>
    transaction(() => {
      const existing = db
        .prepare(
          "SELECT last_sent_at, cooldown_ms, suppressed_count FROM dedupe_state WHERE chat_id = ? AND dedupe_key = ?"
        )
        .get(chatId, dedupeKey);

      if (isRecord(existing)) {
        const lastSentAt = numOrZero(existing.last_sent_at);
        const activeCooldown =
          cooldownMs > 0 ? cooldownMs : numOrZero(existing.cooldown_ms);
        const currentSuppressed = numOrZero(existing.suppressed_count);

        if (nowMs - lastSentAt < activeCooldown) {
          const nextSuppressed = currentSuppressed + 1;
          db.prepare(
            "UPDATE dedupe_state SET suppressed_count = ? WHERE chat_id = ? AND dedupe_key = ?"
          ).run(nextSuppressed, chatId, dedupeKey);
          return {
            suppressed: true,
            suppressedCount: nextSuppressed,
            previousSuppressedCount: currentSuppressed,
          };
        }

        return {
          suppressed: false,
          suppressedCount: 0,
          previousSuppressedCount: currentSuppressed,
        };
      }

      return {
        suppressed: false,
        suppressedCount: 0,
        previousSuppressedCount: 0,
      };
    });

  const recordDedupeDelivered = (
    chatId: number,
    dedupeKey: string,
    cooldownMs: number,
    nowMs: number = Date.now()
  ): void => {
    db.prepare(
      `INSERT INTO dedupe_state (chat_id, dedupe_key, last_sent_at, cooldown_ms, suppressed_count)
       VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(chat_id, dedupe_key) DO UPDATE SET
         last_sent_at = excluded.last_sent_at,
         cooldown_ms = excluded.cooldown_ms,
         suppressed_count = 0`
    ).run(chatId, dedupeKey, nowMs, cooldownMs);
  };

  const insertMessage = (input: InsertMessageInput): MessageRecord => {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const fieldsJson =
      input.fields === undefined || input.fields === null
        ? null
        : JSON.stringify(input.fields);
    const attachmentsJson =
      input.attachments === undefined || input.attachments === null
        ? null
        : JSON.stringify(input.attachments);

    db.prepare(
      `INSERT INTO messages (
        id, direction, telegram_message_id, chat_id, reply_to_message_id,
        text, parse_mode, severity, source, title,
        fields_json, attachments_json, prompt_id, silent, suppressed_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.direction,
      input.telegramMessageId ?? null,
      input.chatId,
      input.replyToMessageId ?? null,
      input.text ?? null,
      input.parseMode ?? null,
      input.severity ?? null,
      input.source ?? null,
      input.title ?? null,
      fieldsJson,
      attachmentsJson,
      input.promptId ?? null,
      input.silent === true ? 1 : 0,
      input.suppressedCount ?? 0,
      createdAt
    );

    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    const mapped = mapMessageRow(row);
    if (mapped === null) {
      throw new Error(`Failed to read back inserted message ${id}`);
    }
    return mapped;
  };

  const updateMessageText = (
    chatId: number,
    telegramMessageId: number,
    text: string
  ): void => {
    db.prepare(
      "UPDATE messages SET text = ? WHERE chat_id = ? AND telegram_message_id = ?"
    ).run(text, chatId, telegramMessageId);
  };

  const deleteMessageByTelegramId = (
    chatId: number,
    telegramMessageId: number
  ): void => {
    db.prepare(
      "DELETE FROM messages WHERE chat_id = ? AND telegram_message_id = ?"
    ).run(chatId, telegramMessageId);
  };

  const getMessageByTelegramId = (
    telegramMessageId: number,
    chatId?: number
  ): MessageRecord | null => {
    const row =
      chatId === undefined
        ? db
            .prepare(
              "SELECT * FROM messages WHERE telegram_message_id = ? ORDER BY created_at DESC LIMIT 1"
            )
            .get(telegramMessageId)
        : db
            .prepare(
              "SELECT * FROM messages WHERE chat_id = ? AND telegram_message_id = ? ORDER BY created_at DESC LIMIT 1"
            )
            .get(chatId, telegramMessageId);
    return mapMessageRow(row);
  };

  const listMessages = (filter: ListMessagesFilter = {}): MessageRecord[] => {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.chatId !== undefined) {
      clauses.push("chat_id = ?");
      params.push(filter.chatId);
    }
    if (filter.direction !== undefined) {
      clauses.push("direction = ?");
      params.push(filter.direction);
    }
    if (filter.sinceMs !== undefined) {
      clauses.push("created_at >= ?");
      params.push(filter.sinceMs);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 20));
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT * FROM messages ${where} ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params);

    const mapped: MessageRecord[] = [];
    for (const row of rows) {
      const item = mapMessageRow(row);
      if (item !== null) {
        mapped.push(item);
      }
    }
    return mapped;
  };

  const listPendingUnrepliedPrompts = (chatId: number): PromptRecord[] => {
    const rows = db
      .prepare(
        "SELECT * FROM prompts WHERE chat_id = ? AND status = 'pending' AND allow_unreplied = 1 ORDER BY created_at ASC"
      )
      .all(chatId);
    const mapped: PromptRecord[] = [];
    for (const row of rows) {
      const item = mapPromptRow(row);
      if (item !== null) {
        mapped.push(item);
      }
    }
    return mapped;
  };

  const findRepliesForMessage = (
    telegramMessageId: number,
    options?: {
      readonly chatId?: number | undefined;
      readonly allowUnreplied?: boolean | undefined;
    }
  ): MessageRecord[] => {
    const resolvedChatId =
      options?.chatId ?? getMessageByTelegramId(telegramMessageId)?.chatId;
    if (resolvedChatId === undefined) {
      return [];
    }

    const explicitRows = db
      .prepare(
        "SELECT * FROM messages WHERE chat_id = ? AND direction = 'inbound' AND reply_to_message_id = ? ORDER BY created_at ASC"
      )
      .all(resolvedChatId, telegramMessageId);

    const explicit: MessageRecord[] = [];
    for (const row of explicitRows) {
      const item = mapMessageRow(row);
      if (item !== null) {
        explicit.push(item);
      }
    }
    if (explicit.length > 0 || options?.allowUnreplied !== true) {
      return explicit;
    }

    const target = getMessageByTelegramId(telegramMessageId, resolvedChatId);
    if (target === null || target.direction !== "outbound") {
      return [];
    }

    // Do not claim un-replied text if any pending prompt in this chat is claiming un-replied replies
    if (listPendingUnrepliedPrompts(resolvedChatId).length > 0) {
      return [];
    }

    // Ensure no newer outbound message was sent in this chat after the target message
    const newerOutbound = db
      .prepare(
        "SELECT 1 FROM messages WHERE chat_id = ? AND direction = 'outbound' AND created_at > ? AND id != ? LIMIT 1"
      )
      .get(resolvedChatId, target.createdAt, target.id);
    if (newerOutbound !== undefined) {
      return [];
    }

    const unrepliedRows = db
      .prepare(
        `SELECT * FROM messages
         WHERE chat_id = ?
           AND direction = 'inbound'
           AND reply_to_message_id IS NULL
           AND prompt_id IS NULL
           AND created_at >= ?
         ORDER BY created_at ASC`
      )
      .all(resolvedChatId, target.createdAt);

    const unreplied: MessageRecord[] = [];
    for (const row of unrepliedRows) {
      const item = mapMessageRow(row);
      if (item !== null) {
        unreplied.push(item);
      }
    }
    return unreplied;
  };

  const getPromptById = (id: string): PromptRecord | null => {
    const row = db.prepare("SELECT * FROM prompts WHERE id = ?").get(id);
    return mapPromptRow(row);
  };

  const getPromptByShortId = (shortId: string): PromptRecord | null => {
    const row = db
      .prepare("SELECT * FROM prompts WHERE short_id = ?")
      .get(shortId);
    return mapPromptRow(row);
  };

  const getPromptByTelegramMessageId = (
    telegramMessageId: number,
    chatId: number
  ): PromptRecord | null => {
    const row = db
      .prepare(
        "SELECT * FROM prompts WHERE chat_id = ? AND telegram_message_id = ? ORDER BY created_at DESC LIMIT 1"
      )
      .get(chatId, telegramMessageId);
    return mapPromptRow(row);
  };

  const createPrompt = (input: CreatePromptInput): PromptRecord => {
    const id = input.id ?? randomUUID();
    const shortId = input.shortId ?? generateShortId(8);
    const nowMs = input.createdAt ?? Date.now();
    const optionsJson =
      input.options === undefined || input.options === null
        ? null
        : JSON.stringify(input.options);

    db.prepare(
      `INSERT INTO prompts (
        id, short_id, telegram_message_id, chat_id, status, text, source,
        options_json, allow_unreplied, correlation_id, expires_at,
        edit_on_close, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      shortId,
      input.telegramMessageId ?? null,
      input.chatId,
      input.text,
      input.source ?? null,
      optionsJson,
      input.allowUnreplied === false ? 0 : 1,
      input.correlationId ?? null,
      input.expiresAt ?? null,
      input.editOnClose === false ? 0 : 1,
      nowMs,
      nowMs
    );

    const created = getPromptById(id);
    if (created === null) {
      throw new Error(`Failed to read back created prompt ${id}`);
    }
    return created;
  };

  const setPromptTelegramMessageId = (
    promptId: string,
    telegramMessageId: number
  ): void => {
    db.prepare(
      "UPDATE prompts SET telegram_message_id = ?, updated_at = ? WHERE id = ?"
    ).run(telegramMessageId, Date.now(), promptId);
  };

  const updatePromptTextByTelegramMessageId = (
    chatId: number,
    telegramMessageId: number,
    text: string
  ): void => {
    db.prepare(
      "UPDATE prompts SET text = ?, updated_at = ? WHERE chat_id = ? AND telegram_message_id = ? AND status = 'pending'"
    ).run(text, Date.now(), chatId, telegramMessageId);
  };

  const listPrompts = (filter?: {
    readonly chatId?: number | undefined;
    readonly status?: PromptStatus | undefined;
    readonly limit?: number | undefined;
  }): PromptRecord[] => {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.chatId !== undefined) {
      clauses.push("chat_id = ?");
      params.push(filter.chatId);
    }
    if (filter?.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 20));
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT * FROM prompts ${where} ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params);

    const mapped: PromptRecord[] = [];
    for (const row of rows) {
      const item = mapPromptRow(row);
      if (item !== null) {
        mapped.push(item);
      }
    }
    return mapped;
  };

  const countPendingPrompts = (chatId?: number): number => {
    const row =
      chatId === undefined
        ? db
            .prepare(
              "SELECT COUNT(*) AS count FROM prompts WHERE status = 'pending'"
            )
            .get()
        : db
            .prepare(
              "SELECT COUNT(*) AS count FROM prompts WHERE chat_id = ? AND status = 'pending'"
            )
            .get(chatId);
    return isRecord(row) && typeof row.count === "number" ? row.count : 0;
  };

  const answerPromptIfPending = (
    id: string,
    answer: AnswerPromptInput
  ): PromptRecord | null =>
    transaction(() => {
      const nowMs = answer.answeredAt ?? Date.now();
      const result = db
        .prepare(
          `UPDATE prompts
           SET status = 'answered',
               answer_text = ?,
               answer_value = ?,
               answer_source = ?,
               answer_message_id = ?,
               answered_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'pending'`
        )
        .run(
          answer.answerText,
          answer.answerValue,
          answer.answerSource,
          answer.answerMessageId,
          nowMs,
          nowMs,
          id
        );

      if (result.changes === 0) {
        return null;
      }
      return getPromptById(id);
    });

  const cancelPromptIfPending = (
    id: string,
    options?: {
      readonly chatId?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ): PromptRecord | null =>
    transaction(() => {
      const nowMs = options?.nowMs ?? Date.now();
      const result =
        options?.chatId === undefined
          ? db
              .prepare(
                `UPDATE prompts
                 SET status = 'cancelled', updated_at = ?
                 WHERE (id = ? OR short_id = ?) AND status = 'pending'`
              )
              .run(nowMs, id, id)
          : db
              .prepare(
                `UPDATE prompts
                 SET status = 'cancelled', updated_at = ?
                 WHERE (id = ? OR short_id = ?) AND chat_id = ? AND status = 'pending'`
              )
              .run(nowMs, id, id, options.chatId);

      if (result.changes === 0) {
        return null;
      }
      return getPromptById(id) ?? getPromptByShortId(id);
    });

  const expirePromptIfPending = (
    id: string,
    options?: {
      readonly chatId?: number | undefined;
      readonly nowMs?: number | undefined;
    }
  ): PromptRecord | null =>
    transaction(() => {
      const nowMs = options?.nowMs ?? Date.now();
      const result =
        options?.chatId === undefined
          ? db
              .prepare(
                `UPDATE prompts
                 SET status = 'timed_out', updated_at = ?
                 WHERE (id = ? OR short_id = ?) AND status = 'pending'`
              )
              .run(nowMs, id, id)
          : db
              .prepare(
                `UPDATE prompts
                 SET status = 'timed_out', updated_at = ?
                 WHERE (id = ? OR short_id = ?) AND chat_id = ? AND status = 'pending'`
              )
              .run(nowMs, id, id, options.chatId);

      if (result.changes === 0) {
        return null;
      }
      return getPromptById(id) ?? getPromptByShortId(id);
    });

  const cancelAllPendingPrompts = (options?: {
    readonly chatId?: number | undefined;
    readonly nowMs?: number | undefined;
  }): PromptRecord[] =>
    transaction(() => {
      const nowMs = options?.nowMs ?? Date.now();
      const pendingRows =
        options?.chatId === undefined
          ? db
              .prepare(
                "SELECT id FROM prompts WHERE status = 'pending' ORDER BY created_at DESC"
              )
              .all()
          : db
              .prepare(
                "SELECT id FROM prompts WHERE chat_id = ? AND status = 'pending' ORDER BY created_at DESC"
              )
              .all(options.chatId);
      const pendingIds: string[] = [];
      for (const row of pendingRows) {
        if (isRecord(row) && typeof row.id === "string") {
          pendingIds.push(row.id);
        }
      }
      if (pendingIds.length === 0) {
        return [];
      }
      if (options?.chatId === undefined) {
        db.prepare(
          "UPDATE prompts SET status = 'cancelled', updated_at = ? WHERE status = 'pending'"
        ).run(nowMs);
      } else {
        db.prepare(
          "UPDATE prompts SET status = 'cancelled', updated_at = ? WHERE chat_id = ? AND status = 'pending'"
        ).run(nowMs, options.chatId);
      }

      const cancelled: PromptRecord[] = [];
      for (const id of pendingIds) {
        const updated = getPromptById(id);
        if (updated !== null) {
          cancelled.push(updated);
        }
      }
      return cancelled;
    });

  const removeReceiver = (
    userId: number,
    nowMs: number = Date.now()
  ): RemoveReceiverResult =>
    transaction(() => {
      const pendingRows = db
        .prepare(
          "SELECT id FROM prompts WHERE chat_id = ? AND status = 'pending' ORDER BY created_at DESC"
        )
        .all(userId);
      const pendingIds: string[] = [];
      for (const row of pendingRows) {
        if (isRecord(row) && typeof row.id === "string") {
          pendingIds.push(row.id);
        }
      }
      if (pendingIds.length > 0) {
        db.prepare(
          "UPDATE prompts SET status = 'cancelled', updated_at = ? WHERE chat_id = ? AND status = 'pending'"
        ).run(nowMs, userId);
      }
      const cancelledPrompts: PromptRecord[] = [];
      for (const id of pendingIds) {
        const updated = getPromptById(id);
        if (updated !== null) {
          cancelledPrompts.push(updated);
        }
      }
      const result = db
        .prepare("DELETE FROM receivers WHERE user_id = ?")
        .run(userId);
      return {
        removed: Number(result.changes) > 0,
        cancelledPrompts,
      };
    });

  const deletePrompt = (id: string): void => {
    db.prepare("DELETE FROM prompts WHERE id = ?").run(id);
  };

  const expireDuePrompts = (nowMs: number = Date.now()): PromptRecord[] =>
    transaction(() => {
      const dueRows = db
        .prepare(
          "SELECT id FROM prompts WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?"
        )
        .all(nowMs);

      const dueIds: string[] = [];
      for (const row of dueRows) {
        if (isRecord(row) && typeof row.id === "string") {
          dueIds.push(row.id);
        }
      }
      if (dueIds.length === 0) {
        return [];
      }

      db.prepare(
        "UPDATE prompts SET status = 'timed_out', updated_at = ? WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?"
      ).run(nowMs, nowMs);

      const expired: PromptRecord[] = [];
      for (const id of dueIds) {
        const updated = getPromptById(id);
        if (updated !== null) {
          expired.push(updated);
        }
      }
      return expired;
    });

  const getUserState = (userId: number, key: string): unknown => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return undefined;
    }
    const trimmed = key.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const row = db
      .prepare(
        "SELECT value_json FROM user_state WHERE user_id = ? AND key = ?"
      )
      .get(userId, trimmed);
    if (!isRecord(row) || typeof row.value_json !== "string") {
      return undefined;
    }
    try {
      return JSON.parse(row.value_json) as unknown;
    } catch {
      return undefined;
    }
  };

  const setUserState = (
    userId: number,
    key: string,
    value: unknown,
    nowMs: number = Date.now()
  ): void => {
    validateUserStateUserId(userId);
    const normalizedKey = normalizeUserStateKey(key);
    const valueJson = serializeUserStateValue(value);
    db.prepare(
      `INSERT INTO user_state (user_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`
    ).run(userId, normalizedKey, valueJson, nowMs);
  };

  const deleteUserState = (userId: number, key: string): boolean => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return false;
    }
    const trimmed = key.trim();
    if (trimmed.length === 0) {
      return false;
    }
    const result = db
      .prepare("DELETE FROM user_state WHERE user_id = ? AND key = ?")
      .run(userId, trimmed);
    return Number(result.changes) > 0;
  };

  const getAllUserState = (userId: number): Record<string, unknown> => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return {};
    }
    const rows = db
      .prepare(
        "SELECT key, value_json FROM user_state WHERE user_id = ? ORDER BY key ASC"
      )
      .all(userId);
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      if (
        !isRecord(row) ||
        typeof row.key !== "string" ||
        typeof row.value_json !== "string"
      ) {
        continue;
      }
      try {
        result[row.key] = JSON.parse(row.value_json) as unknown;
      } catch {
        // Ignore corrupted JSON entries
      }
    }
    return result;
  };

  const clearUserState = (userId: number): number => {
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return 0;
    }
    const result = db
      .prepare("DELETE FROM user_state WHERE user_id = ?")
      .run(userId);
    return Number(result.changes);
  };

  return {
    getState,
    setState,
    deleteState,
    getLastUpdateId,
    setLastUpdateId,
    upsertReceiver,
    getReceiverById,
    getReceiverByUsername,
    resolveReceiver,
    isReceiverRegistered,
    listReceivers,
    countReceivers,
    removeReceiver,
    getReceiverMutedUntil,
    setReceiverMutedUntil,
    getRegistrationAttempt,
    setAwaitingPassword,
    recordFailedPasswordAttempt,
    clearRegistrationAttempt,
    checkAndRecordDedupe,
    checkDedupe,
    recordDedupeDelivered,
    insertMessage,
    updateMessageText,
    deleteMessageByTelegramId,
    getMessageByTelegramId,
    listMessages,
    findRepliesForMessage,
    createPrompt,
    setPromptTelegramMessageId,
    updatePromptTextByTelegramMessageId,
    getPromptById,
    getPromptByShortId,
    getPromptByTelegramMessageId,
    listPrompts,
    countPendingPrompts,
    listPendingUnrepliedPrompts,
    answerPromptIfPending,
    cancelPromptIfPending,
    expirePromptIfPending,
    cancelAllPendingPrompts,
    deletePrompt,
    expireDuePrompts,
    getUserState,
    setUserState,
    deleteUserState,
    getAllUserState,
    clearUserState,
  };
};
