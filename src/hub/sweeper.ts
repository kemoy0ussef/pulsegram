import type { Logger } from "../core/logger.js";
import type { PromptRecord } from "../core/types.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type { HubEventBus } from "./events.js";

export interface PromptSweeperOptions {
  readonly repos: PulsegramRepositories;
  readonly events: HubEventBus;
  readonly logger: Logger;
  readonly onExpiredTelegramCleanup: (prompt: PromptRecord) => Promise<void>;
  readonly intervalMs?: number | undefined;
}

export interface PromptSweeper {
  readonly start: () => void;
  readonly stop: () => void;
  readonly sweepOnce: (nowMs?: number) => Promise<PromptRecord[]>;
}

export const createPromptSweeper = (
  options: PromptSweeperOptions
): PromptSweeper => {
  const intervalMs = options.intervalMs ?? 1000;
  let timer: NodeJS.Timeout | undefined;
  let running = false;

  const sweepOnce = async (
    nowMs: number = Date.now()
  ): Promise<PromptRecord[]> => {
    const expired = options.repos.expireDuePrompts(nowMs);
    if (expired.length === 0) {
      return [];
    }

    await Promise.all(
      expired.map(async (prompt) => {
        options.events.emit("prompt.updated", prompt);
        try {
          await options.onExpiredTelegramCleanup(prompt);
        } catch (error) {
          options.logger.warn("Failed to clean up expired prompt on Telegram", {
            promptId: prompt.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
    );

    return expired;
  };

  const runScheduledSweep = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    try {
      await sweepOnce();
    } catch (error) {
      options.logger.warn("Prompt expiry sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      running = false;
    }
  };

  const start = (): void => {
    if (timer !== undefined) {
      return;
    }
    timer = setInterval(() => {
      void runScheduledSweep();
    }, intervalMs);
    timer.unref();
  };

  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  return {
    start,
    stop,
    sweepOnce,
  };
};
