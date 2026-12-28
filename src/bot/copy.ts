import {
  INPUT_FIELD_PLACEHOLDER,
  OVERSIZE_DOCUMENT_CAPTION,
  START_COMMAND_DESCRIPTION,
  TG_BUTTONS,
  TG_MESSAGES,
  TG_TOASTS,
} from "../hub/messages.js";
import type { BotExtension } from "./types.js";

export interface ResolvedBotButtonsCopy {
  readonly refresh: string;
  readonly cancelAll: string;
  readonly unmuteNow: string;
  readonly confirmLeave: string;
  readonly confirmRemove: string;
  readonly cancel: string;
  readonly muteDurations: typeof TG_BUTTONS.muteDurations;
  readonly historyCount: typeof TG_BUTTONS.historyCount;
}

export interface ResolvedBotToastsCopy {
  readonly adminOnly: string;
  readonly subscribersRefreshed: string;
  readonly subscriberNotFound: string;
  readonly confirmRemoveSubscriber: typeof TG_TOASTS.confirmRemoveSubscriber;
  readonly removedSubscriber: typeof TG_TOASTS.removedSubscriber;
  readonly subscriberAlreadyRemoved: string;
  readonly promptAlreadyClosed: string;
  readonly cancelled: string;
  readonly statusRefreshed: string;
  readonly pendingRefreshed: string;
  readonly cancelledPrompt: typeof TG_TOASTS.cancelledPrompt;
  readonly cancelledMultiplePrompts: typeof TG_TOASTS.cancelledMultiplePrompts;
  readonly invalidDuration: string;
  readonly mutedFor: typeof TG_TOASTS.mutedFor;
  readonly unmuted: string;
  readonly showingHistory: typeof TG_TOASTS.showingHistory;
  readonly unregistered: string;
  readonly unrecognizedButton: string;
  readonly promptInactive: string;
  readonly selectedOption: typeof TG_TOASTS.selectedOption;
}

export interface ResolvedBotMessagesCopy {
  readonly helpHtml: string;
  readonly alreadyRegisteredHtml: () => string;
  readonly unknownCommandHtml: typeof TG_MESSAGES.unknownCommandHtml;
  readonly statusHtml: typeof TG_MESSAGES.statusHtml;
  readonly pendingEmptyHtml: string;
  readonly pendingHeaderHtml: typeof TG_MESSAGES.pendingHeaderHtml;
  readonly pendingNoExpiry: string;
  readonly pendingExpiresIn: typeof TG_MESSAGES.pendingExpiresIn;
  readonly muteCurrentlyMutedLine: typeof TG_MESSAGES.muteCurrentlyMutedLine;
  readonly mutePromptLine: string;
  readonly invalidDurationHtml: typeof TG_MESSAGES.invalidDurationHtml;
  readonly mutedConfirmationHtml: typeof TG_MESSAGES.mutedConfirmationHtml;
  readonly unmutedHtml: string;
  readonly historyEmptyHtml: string;
  readonly historyHeaderHtml: typeof TG_MESSAGES.historyHeaderHtml;
  readonly historyMediaPlaceholder: string;
  readonly leaveConfirmHtml: string;
  readonly leaveCancelledHtml: string;
  readonly leaveDoneCommandHtml: string;
  readonly leaveDoneCallbackEditHtml: string;
  readonly leaveDoneCallbackFollowUpHtml: string;
  readonly adminOnlyHtml: string;
  readonly subscribersEmptyHtml: string;
  readonly subscribersHeaderHtml: typeof TG_MESSAGES.subscribersHeaderHtml;
  readonly subscriberNoUsername: string;
  readonly subscriberAdminTag: string;
  readonly subscriberMutedTag: string;
  readonly subscribersOmittedLine: typeof TG_MESSAGES.subscribersOmittedLine;
  readonly subscribersOverflowHintHtml: string;
  readonly removeSubscriberConfirmHtml: typeof TG_MESSAGES.removeSubscriberConfirmHtml;
  readonly removedByAdminNoticeHtml: string;
  readonly removedSubscriberConfirmHtml: typeof TG_MESSAGES.removedSubscriberConfirmHtml;
  readonly subscriberNotFoundHtml: typeof TG_MESSAGES.subscriberNotFoundHtml;
  readonly passwordPromptHtml: string;
  readonly passwordUpdatedEditHtml: string;
  readonly passwordUpdatedMessageHtml: string;
  readonly passwordCancelledHtml: string;
  readonly passwordExpiredHtml: string;
  readonly passwordEmptyHtml: string;
  readonly cancelAllHtml: typeof TG_MESSAGES.cancelAllHtml;
  readonly cancelNotFoundHtml: typeof TG_MESSAGES.cancelNotFoundHtml;
  readonly cancelSingleHtml: typeof TG_MESSAGES.cancelSingleHtml;
  readonly registrationWelcomeHtml: string;
  readonly registrationInvalidPasswordHtml: string;
  readonly registrationLockoutHtml: typeof TG_MESSAGES.registrationLockoutHtml;
  readonly registrationSuccessHtml: (userId: number) => string;
  readonly ambiguousPromptsHtml: typeof TG_MESSAGES.ambiguousPromptsHtml;
}

export interface ResolvedBotCopy {
  readonly startCommandDescription: string;
  readonly inputFieldPlaceholder: string;
  readonly oversizeDocumentCaption: string;
  readonly buttons: ResolvedBotButtonsCopy;
  readonly toasts: ResolvedBotToastsCopy;
  readonly messages: ResolvedBotMessagesCopy;
}

const ALLOWED_BUTTON_OVERRIDE_KEYS = [
  "refresh",
  "cancelAll",
  "unmuteNow",
  "confirmLeave",
  "confirmRemove",
  "cancel",
] as const;

const ALLOWED_TOAST_OVERRIDE_KEYS = [
  "adminOnly",
  "subscribersRefreshed",
  "subscriberNotFound",
  "subscriberAlreadyRemoved",
  "promptAlreadyClosed",
  "cancelled",
  "statusRefreshed",
  "pendingRefreshed",
  "invalidDuration",
  "unmuted",
  "unregistered",
  "unrecognizedButton",
  "promptInactive",
] as const;

const ALLOWED_MESSAGE_OVERRIDE_KEYS = [
  "helpHtml",
  "pendingEmptyHtml",
  "mutePromptLine",
  "unmutedHtml",
  "historyEmptyHtml",
  "leaveConfirmHtml",
  "leaveCancelledHtml",
  "leaveDoneCommandHtml",
  "leaveDoneCallbackEditHtml",
  "leaveDoneCallbackFollowUpHtml",
  "adminOnlyHtml",
  "subscribersEmptyHtml",
  "removedByAdminNoticeHtml",
  "passwordPromptHtml",
  "passwordUpdatedEditHtml",
  "passwordUpdatedMessageHtml",
  "passwordCancelledHtml",
  "passwordExpiredHtml",
  "passwordEmptyHtml",
  "registrationWelcomeHtml",
  "registrationInvalidPasswordHtml",
] as const;

const pickAllowedStringOverrides = <K extends string>(
  source: Readonly<Record<string, unknown>> | undefined,
  allowedKeys: readonly K[]
): Partial<Record<K, string>> => {
  const result: Partial<Record<K, string>> = {};
  if (source === undefined || typeof source !== "object") {
    return result;
  }
  for (const key of allowedKeys) {
    const value = source[key];
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
};

export const resolveBotCopy = (extension?: BotExtension): ResolvedBotCopy => {
  const copy = extension?.copy;
  const buttonOverrides = pickAllowedStringOverrides(
    copy?.buttons,
    ALLOWED_BUTTON_OVERRIDE_KEYS
  );
  const toastOverrides = pickAllowedStringOverrides(
    copy?.toasts,
    ALLOWED_TOAST_OVERRIDE_KEYS
  );
  const messageOverrides = pickAllowedStringOverrides(
    copy?.messages,
    ALLOWED_MESSAGE_OVERRIDE_KEYS
  );
  const helpHtml = messageOverrides.helpHtml ?? TG_MESSAGES.helpHtml;

  return {
    startCommandDescription:
      typeof copy?.startCommandDescription === "string"
        ? copy.startCommandDescription
        : START_COMMAND_DESCRIPTION,
    inputFieldPlaceholder:
      typeof copy?.inputFieldPlaceholder === "string"
        ? copy.inputFieldPlaceholder
        : INPUT_FIELD_PLACEHOLDER,
    oversizeDocumentCaption:
      typeof copy?.oversizeDocumentCaption === "string"
        ? copy.oversizeDocumentCaption
        : OVERSIZE_DOCUMENT_CAPTION,
    buttons: {
      ...TG_BUTTONS,
      ...buttonOverrides,
    },
    toasts: {
      ...TG_TOASTS,
      ...toastOverrides,
    },
    messages: {
      ...TG_MESSAGES,
      ...messageOverrides,
      helpHtml,
      alreadyRegisteredHtml: () => `أنت مسجّل بالفعل!\n\n${helpHtml}`,
      registrationSuccessHtml: (userId: number) =>
        `تم تسجيلك بنجاح! رقم حسابك هو <code>${String(userId)}</code>.\n\n${helpHtml}`,
    },
  };
};
