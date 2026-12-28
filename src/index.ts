export {
  createBot,
  defineBot,
  resolveBotExtensionInput,
} from "./bot/builder.js";
export type {
  BotDefinition,
  BotExtensionInput,
  CreateBotOptions,
  PulsegramBot,
  RunningBot,
  StartBotOptions,
} from "./bot/builder.js";
export {
  buildCustomInlineKeyboard,
  inlineButton,
  MAX_INLINE_BUTTON_LABEL_LENGTH,
  MAX_INLINE_BUTTONS_PER_ROW,
  MAX_INLINE_BUTTONS_TOTAL,
} from "./bot/buttons.js";
export type { InlineButtonSpec } from "./bot/buttons.js";
export { resolveBotCopy } from "./bot/copy.js";
export type {
  ResolvedBotButtonsCopy,
  ResolvedBotCopy,
  ResolvedBotMessagesCopy,
  ResolvedBotToastsCopy,
} from "./bot/copy.js";
export { loadBotExtensionFromFile } from "./bot/loader.js";
export type { ConnectBotOptions, ConnectedBot } from "./bot/remote-client.js";
export { serializeBotManifest } from "./bot/remote-protocol.js";
export type { RemoteBotManifest } from "./bot/remote-protocol.js";
export type {
  BeforeFinalizeDecision,
  BeforeRegisterDecision,
  BotAccessLevel,
  BotActionDefinition,
  BotAskOptions,
  BotCallbackContext,
  BotCommandContext,
  BotCommandDefinition,
  BotContext,
  BotCopyOverrides,
  BotErrorHandler,
  BotExtension,
  BotKeyboardBuiltinItem,
  BotKeyboardConfig,
  BotKeyboardLayoutRow,
  BotLeaveContext,
  BotMenuButtonDefinition,
  BotMenuButtonPlacement,
  BotMessageContext,
  BotMessagePayload,
  BotMiddleware,
  BotRegistrationConfig,
  BotRegistrationContext,
  BotReplyFileOptions,
  BotStagesConfig,
  BotStartContext,
  BotUserState,
  BotVisibilityContext,
  BuiltinMenuButtonId,
  HandlerConcurrencyPolicy,
  MenuButtonVisibility,
  RegistrationMode,
  StageHookConfig,
  StageMessageFn,
  StageMessageInput,
  StageMessageMode,
  StageMessageResult,
} from "./bot/types.js";
export {
  validateBotExtension,
  validateMessagePayload,
} from "./bot/validate.js";
export {
  DEFAULT_API_BASE_URL,
  DEFAULT_HUB_HOST,
  DEFAULT_HUB_PORT,
  ensureHubSecret,
  formatHostForUrl,
  getConfigFilePath,
  getHubSecretPath,
  isLocalHost,
  isLocalUrl,
  loadConfigFile,
  parseDotEnv,
  readHubSecretIfExists,
  resolveConfig,
  resolveDefaultDataDir,
  saveConfigFile,
} from "./core/config.js";
export { formatDuration, parseDuration } from "./core/duration.js";
export {
  createAuthError,
  createConfigError,
  createHubUnavailableError,
  createTimeoutError,
  createValidationError,
  PulsegramError,
} from "./core/errors.js";
export type { PulsegramErrorCode } from "./core/errors.js";
export {
  chunkTextForTelegram,
  escapeHtml,
  formatAlertHtmlChunks,
  formatAlertPlainText,
  splitCaptionForTelegram,
  TELEGRAM_MAX_CAPTION_LENGTH,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from "./core/format.js";
export { createLogger, redactSecrets } from "./core/logger.js";
export { matchesReply } from "./core/matchers.js";
export {
  hashPassword,
  hasRegistrationPassword,
  isPasswordHash,
  verifyPasswordHash,
  verifyPlaintextPassword,
  verifyRegistrationPassword,
} from "./core/password.js";
export type {
  AlertLevel,
  AnswerSource,
  AskResult,
  MessageAttachment,
  MessageDirection,
  MessageRecord,
  OnMismatchMode,
  OversizeMode,
  PromptButton,
  PromptRecord,
  PromptStatus,
  PulsegramConfigInput,
  PulsegramFileConfig,
  ReceiverRecord,
  ReceiverTarget,
  RegistrationAttempt,
  ResolvedPulsegramConfig,
} from "./core/types.js";
export {
  DB_FILENAME,
  getDatabasePath,
  openPulsegramDatabase,
} from "./db/database.js";
export type { PulsegramDatabase } from "./db/database.js";
export { LATEST_SCHEMA_VERSION, runMigrations } from "./db/migrations.js";
export {
  createRepositories,
  MAX_USER_STATE_KEY_LENGTH,
  MAX_USER_STATE_VALUE_BYTES,
} from "./db/repositories.js";
export type {
  AnswerPromptInput,
  CreatePromptInput,
  DedupeCheckResult,
  FailedPasswordResult,
  InsertMessageInput,
  ListMessagesFilter,
  PulsegramRepositories,
  RemoveReceiverResult,
  UpsertReceiverInput,
} from "./db/repositories.js";
export { createHubEventBus } from "./hub/events.js";
export type {
  HubEventBus,
  HubEventMap,
  HubEventName,
  HubStatusSnapshot,
  Unsubscribe,
} from "./hub/events.js";
export {
  acquireDaemonLock,
  ensureDaemonRunning,
  getDaemonStatus,
  getHubHealthTimeoutMs,
  LOCAL_HUB_HEALTH_TIMEOUT_MS,
  probeHubHealth,
  probeHubHealthWithReason,
  releaseDaemonLock,
  REMOTE_HUB_HEALTH_TIMEOUT_MS,
  stopDaemon,
} from "./hub/lifecycle.js";
export type {
  DaemonLockInfo,
  DaemonStatusInfo,
  EnsureDaemonOptions,
  HubHealthFailureReason,
  HubHealthProbeResult,
  HubHealthResponse,
} from "./hub/lifecycle.js";
export { startHubDaemon, PULSEGRAM_VERSION } from "./hub/server.js";
export type { HubDaemon, HubDaemonOptions } from "./hub/server.js";
export { createPulsegramMcpServer, startMcpStdioServer } from "./mcp/server.js";
export type { PulsegramMcpOptions } from "./mcp/server.js";
export { createClient } from "./sdk/client.js";
export { createMessageHandle } from "./sdk/handle.js";
export type { MessageHandleActions, MessageHandleData } from "./sdk/handle.js";
export {
  ask,
  broadcast,
  broadcastFile,
  cancelAllPrompts,
  cancelPrompt,
  configureDefaultClient,
  deleteMessage,
  downloadFile,
  editMessage,
  getMessages,
  getReplies,
  getStatus,
  listPrompts,
  listReceivers,
  notify,
  removeReceiver,
  resetDefaultClient,
  send,
  sendFile,
  waitForReply,
} from "./sdk/helpers.js";
export { createHubHttpClient } from "./sdk/hub-client.js";
export type {
  HubBroadcastResult,
  HubCreatePromptPayload,
  HubCreatePromptResult,
  HubHttpClient,
  HubSendFilePayload,
  HubSendMessagePayload,
  HubSendResult,
  HubWaitMessageResult,
  HubWaitPromptResult,
} from "./sdk/hub-client.js";
export type {
  AskOptions,
  BroadcastFileOptions,
  BroadcastItemResult,
  BroadcastOptions,
  BroadcastResult,
  ButtonInput,
  CancelAllPromptsResult,
  DeleteOptions,
  DeliveryChannel,
  DownloadedFile,
  EditOptions,
  GetMessagesOptions,
  HubStatusResponse,
  ListPromptsOptions,
  MessageHandle,
  NotifyOptions,
  PulsegramClient,
  PulsegramClientConfig,
  PulsegramMode,
  RemoveReceiverResponse,
  SdkFileInput,
  SendFileOptions,
  SendOptions,
  SubscribeHandlers,
  WaitOptions,
} from "./sdk/types.js";
export {
  buildInlineKeyboard,
  decodeCallbackData,
  decodeExtensionCallback,
  encodeCallbackData,
  encodeExtensionCallback,
  EXTENSION_ACTION_ID_PATTERN,
  EXTENSION_CALLBACK_PREFIX,
  TELEGRAM_MAX_CALLBACK_BYTES,
} from "./telegram/callback.js";
export type { ParsedExtensionCallback } from "./telegram/callback.js";
export {
  TELEGRAM_MAX_UPLOAD_BYTES,
  TelegramClient,
} from "./telegram/client.js";
export {
  isTelegramConflictError,
  isTelegramRateLimitError,
  TelegramApiError,
} from "./telegram/errors.js";
export type {
  TelegramApiErrorDetails,
  TelegramErrorCode,
} from "./telegram/errors.js";
export { abortableSleep, withTelegramRetry } from "./telegram/retry.js";
export type {
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  TelegramApiFailure,
  TelegramApiResponse,
  TelegramApiSuccess,
  TelegramCallbackQuery,
  TelegramChat,
  TelegramDocument,
  TelegramFile,
  TelegramMessage,
  TelegramParseMode,
  TelegramPhotoSize,
  TelegramUpdate,
  TelegramUser,
} from "./telegram/types.js";
