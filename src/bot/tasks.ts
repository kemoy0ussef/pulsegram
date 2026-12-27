import { setTimeout as delay } from "node:timers/promises";

import type { Logger } from "../core/logger.js";
import type { HandlerConcurrencyPolicy } from "./types.js";

const DEFAULT_DRAIN_TIMEOUT_MS = 5000;

interface ActiveTask {
  readonly controller: AbortController;
  readonly cancellable: boolean;
  promise: Promise<void>;
}

export interface BotTaskRegistry {
  readonly launch: (
    chatId: number,
    policy: HandlerConcurrencyPolicy,
    taskFn: (signal: AbortSignal) => Promise<void>
  ) => { readonly started: boolean };
  readonly cancelChat: (chatId: number) => number;
  readonly cancelCancellable: (chatId: number) => number;
  readonly activeCount: (chatId?: number) => number;
  readonly drainAll: (timeoutMs?: number) => Promise<void>;
}

export const createTaskRegistry = (logger: Logger): BotTaskRegistry => {
  const tasksByChat = new Map<number, Set<ActiveTask>>();

  const removeTask = (chatId: number, task: ActiveTask): void => {
    const set = tasksByChat.get(chatId);
    if (set === undefined) {
      return;
    }
    set.delete(task);
    if (set.size === 0) {
      tasksByChat.delete(chatId);
    }
  };

  const launch = (
    chatId: number,
    policy: HandlerConcurrencyPolicy,
    taskFn: (signal: AbortSignal) => Promise<void>
  ): { readonly started: boolean } => {
    const existing = tasksByChat.get(chatId);

    if (policy === "ignore" && existing !== undefined && existing.size > 0) {
      return { started: false };
    }

    if (policy === "cancel-previous" && existing !== undefined) {
      for (const active of existing) {
        if (active.cancellable && !active.controller.signal.aborted) {
          active.controller.abort();
        }
      }
    }

    const controller = new AbortController();
    const task: ActiveTask = {
      controller,
      cancellable: policy !== "parallel",
      promise: Promise.resolve(),
    };

    let chatTasks = tasksByChat.get(chatId);
    if (chatTasks === undefined) {
      chatTasks = new Set<ActiveTask>();
      tasksByChat.set(chatId, chatTasks);
    }
    chatTasks.add(task);

    task.promise = (async () => {
      try {
        await taskFn(controller.signal);
      } catch (error) {
        logger.error("Unhandled error in bot extension task", {
          chatId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        removeTask(chatId, task);
      }
    })();

    return { started: true };
  };

  const cancelChat = (chatId: number): number => {
    const set = tasksByChat.get(chatId);
    if (set === undefined || set.size === 0) {
      return 0;
    }
    let abortedCount = 0;
    for (const active of set) {
      if (!active.controller.signal.aborted) {
        active.controller.abort();
        abortedCount += 1;
      }
    }
    return abortedCount;
  };

  const cancelCancellable = (chatId: number): number => {
    const set = tasksByChat.get(chatId);
    if (set === undefined || set.size === 0) {
      return 0;
    }
    let abortedCount = 0;
    for (const active of set) {
      if (active.cancellable && !active.controller.signal.aborted) {
        active.controller.abort();
        abortedCount += 1;
      }
    }
    return abortedCount;
  };

  const activeCount = (chatId?: number): number => {
    if (chatId !== undefined) {
      return tasksByChat.get(chatId)?.size ?? 0;
    }
    let total = 0;
    for (const set of tasksByChat.values()) {
      total += set.size;
    }
    return total;
  };

  const drainAll = async (
    timeoutMs: number = DEFAULT_DRAIN_TIMEOUT_MS
  ): Promise<void> => {
    const promises: Promise<void>[] = [];
    for (const set of tasksByChat.values()) {
      for (const active of set) {
        if (!active.controller.signal.aborted) {
          active.controller.abort();
        }
        promises.push(active.promise);
      }
    }
    if (promises.length === 0) {
      return;
    }

    const timeoutController = new AbortController();
    const timeoutPromise = delay(Math.max(0, timeoutMs), undefined, {
      signal: timeoutController.signal,
      ref: false,
    }).catch(() => {
      // Aborted when all tasks settle before timeout
    });

    try {
      await Promise.race([Promise.allSettled(promises), timeoutPromise]);
    } finally {
      timeoutController.abort();
    }
  };

  return {
    launch,
    cancelChat,
    cancelCancellable,
    activeCount,
    drainAll,
  };
};
