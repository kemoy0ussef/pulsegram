import { createValidationError } from "../core/errors.js";
import type {
  AskResult,
  MessageRecord,
  ReceiverTarget,
} from "../core/types.js";
import type {
  DeleteOptions,
  DeliveryChannel,
  EditOptions,
  MessageHandle,
  WaitOptions,
} from "./types.js";

export interface MessageHandleData {
  readonly chatId: number;
  readonly id: string | null;
  readonly telegramMessageId: number | null;
  readonly promptId: string | null;
  readonly shortId: string | null;
  readonly suppressed: boolean;
  readonly suppressedCount: number;
  readonly muted: boolean;
  readonly deliveredVia: DeliveryChannel;
}

export interface MessageHandleActions {
  readonly editMessage: (
    telegramMessageId: number,
    text: string,
    options: EditOptions
  ) => Promise<void>;
  readonly deleteMessage: (
    telegramMessageId: number,
    options: DeleteOptions
  ) => Promise<void>;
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
}

export const createMessageHandle = (
  data: MessageHandleData,
  actions: MessageHandleActions
): MessageHandle => {
  const requireTelegramMessageId = (actionName: string): number => {
    if (data.telegramMessageId === null) {
      let reason = "message was not delivered";
      if (data.muted) {
        reason = "message was muted";
      } else if (data.suppressed) {
        reason = "message was suppressed by dedupe cooldown";
      }
      throw createValidationError(`Cannot ${actionName}: ${reason}.`);
    }
    return data.telegramMessageId;
  };

  return {
    chatId: data.chatId,
    id: data.id,
    telegramMessageId: data.telegramMessageId,
    promptId: data.promptId,
    shortId: data.shortId,
    suppressed: data.suppressed,
    suppressedCount: data.suppressedCount,
    muted: data.muted,
    deliveredVia: data.deliveredVia,

    edit: async (text, options) => {
      const tgId = requireTelegramMessageId("edit message");
      await actions.editMessage(tgId, text, { ...options, to: data.chatId });
    },

    delete: async () => {
      const tgId = requireTelegramMessageId("delete message");
      await actions.deleteMessage(tgId, { to: data.chatId });
    },

    waitForReply: async (options) => {
      if (data.promptId !== null) {
        return await actions.waitForReply(data.promptId, options);
      }
      const tgId = requireTelegramMessageId("wait for reply");
      return await actions.waitForReply(tgId, { ...options, to: data.chatId });
    },

    getReplies: async (options) => {
      const tgId = requireTelegramMessageId("get replies");
      return await actions.getReplies(tgId, { ...options, to: data.chatId });
    },
  };
};
