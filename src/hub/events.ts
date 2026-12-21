import type {
  MessageRecord,
  PromptRecord,
  ReceiverRecord,
} from "../core/types.js";

export interface HubStatusSnapshot {
  readonly polling: boolean;
  readonly conflict: boolean;
  readonly lastError: string | null;
  readonly lastUpdateId: number | null;
  readonly pendingPrompts: number;
  readonly receiverCount: number;
}

export interface HubEventMap {
  readonly "prompt.updated": PromptRecord;
  readonly "message.received": MessageRecord;
  readonly "status.changed": HubStatusSnapshot;
  readonly "receiver.registered": ReceiverRecord;
  readonly "receiver.removed": { readonly userId: number };
}

export type HubEventName = keyof HubEventMap;

export type Unsubscribe = () => void;

export interface HubEventBus {
  readonly on: <K extends HubEventName>(
    event: K,
    listener: (payload: HubEventMap[K]) => void
  ) => Unsubscribe;
  readonly emit: <K extends HubEventName>(
    event: K,
    payload: HubEventMap[K]
  ) => void;
  readonly listenerCount: (event?: HubEventName) => number;
  readonly clear: () => void;
}

export const createHubEventBus = (): HubEventBus => {
  const listeners: {
    [K in HubEventName]: Set<(payload: HubEventMap[K]) => void>;
  } = {
    "prompt.updated": new Set(),
    "message.received": new Set(),
    "status.changed": new Set(),
    "receiver.registered": new Set(),
    "receiver.removed": new Set(),
  };

  return {
    on: (event, listener) => {
      const bucket = listeners[event];
      bucket.add(listener);
      return () => {
        bucket.delete(listener);
      };
    },
    emit: (event, payload) => {
      const bucket = listeners[event];
      for (const listener of bucket) {
        try {
          listener(payload);
        } catch {
          // Isolate listener failures from event producers
        }
      }
    },
    listenerCount: (event) => {
      if (event !== undefined) {
        return listeners[event].size;
      }
      return (
        listeners["prompt.updated"].size +
        listeners["message.received"].size +
        listeners["status.changed"].size +
        listeners["receiver.registered"].size +
        listeners["receiver.removed"].size
      );
    },
    clear: () => {
      listeners["prompt.updated"].clear();
      listeners["message.received"].clear();
      listeners["status.changed"].clear();
      listeners["receiver.registered"].clear();
      listeners["receiver.removed"].clear();
    },
  };
};
