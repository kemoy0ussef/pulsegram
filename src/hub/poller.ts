import type { Logger } from "../core/logger.js";
import type { PulsegramRepositories } from "../db/repositories.js";
import type { TelegramClient } from "../telegram/client.js";
import { isTelegramConflictError } from "../telegram/errors.js";
import { abortableSleep } from "../telegram/retry.js";
import type { TelegramUpdate } from "../telegram/types.js";

export interface PollerState {
  readonly running: boolean;
  readonly conflict: boolean;
  readonly lastError: string | null;
  readonly lastPollAt: number | null;
}

export interface TelegramPollerOptions {
  readonly telegram: TelegramClient;
  readonly repos: PulsegramRepositories;
  readonly onUpdate: (update: TelegramUpdate) => Promise<void>;
  readonly logger: Logger;
  readonly pollTimeoutSeconds?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly onStateChange?: ((state: PollerState) => void) | undefined;
}

export interface TelegramPoller {
  readonly start: () => void;
  readonly stop: () => Promise<void>;
  readonly getState: () => PollerState;
}

export const createTelegramPoller = (
  options: TelegramPollerOptions
): TelegramPoller => {
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 30;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const baseBackoffMs = options.baseBackoffMs ?? 500;

  let running = false;
  let conflict = false;
  let lastError: string | null = null;
  let lastPollAt: number | null = null;
  let consecutiveFailures = 0;
  let abortController: AbortController | null = null;
  let inFlightPromise: Promise<void> | null = null;

  const getState = (): PollerState => ({
    running,
    conflict,
    lastError,
    lastPollAt,
  });

  const notifyState = () => {
    options.onStateChange?.(getState());
  };

  const processUpdatesSequentially = async (
    updates: readonly TelegramUpdate[],
    index: number
  ): Promise<void> => {
    const update = updates[index];
    if (update === undefined || !running) {
      return;
    }

    const currentOffset = options.repos.getLastUpdateId();
    if (currentOffset !== null && update.update_id <= currentOffset) {
      await processUpdatesSequentially(updates, index + 1);
      return;
    }

    // Persist offset before/as we process so restarts never replay updates
    options.repos.setLastUpdateId(update.update_id);

    try {
      await options.onUpdate(update);
    } catch (error) {
      options.logger.error("Error handling Telegram update", {
        updateId: update.update_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    await processUpdatesSequentially(updates, index + 1);
  };

  const pollOnce = async (): Promise<void> => {
    if (!running || abortController === null) {
      return;
    }

    const lastUpdateId = options.repos.getLastUpdateId();
    const offset = lastUpdateId === null ? undefined : lastUpdateId + 1;

    try {
      const updates = await options.telegram.getUpdates({
        offset,
        timeout: pollTimeoutSeconds,
        allowedUpdates: ["message", "callback_query"],
        signal: abortController.signal,
      });

      lastPollAt = Date.now();
      const hadError = conflict || lastError !== null;
      conflict = false;
      lastError = null;
      consecutiveFailures = 0;
      if (hadError) {
        notifyState();
      }

      if (updates.length > 0) {
        await processUpdatesSequentially(updates, 0);
      }
    } catch (error) {
      if (!running || abortController.signal.aborted) {
        return;
      }

      consecutiveFailures += 1;
      const isConflict = isTelegramConflictError(error);
      conflict = isConflict;
      lastError = error instanceof Error ? error.message : String(error);
      notifyState();

      options.logger.warn(
        isConflict
          ? "Telegram 409 Conflict detected (another poller is active); backing off"
          : "Telegram getUpdates failed; backing off",
        {
          attempt: consecutiveFailures,
          error: lastError,
        }
      );

      const delayMs = Math.min(
        maxBackoffMs,
        baseBackoffMs * 2 ** (consecutiveFailures - 1)
      );
      try {
        await abortableSleep(delayMs, abortController.signal);
      } catch {
        // Poller aborted during backoff sleep
      }
    }
  };

  const scheduleNextPoll = () => {
    if (!running) {
      return;
    }
    const tick = pollOnce().finally(() => {
      if (inFlightPromise === tick) {
        inFlightPromise = null;
      }
      if (running) {
        setImmediate(scheduleNextPoll);
      }
    });
    inFlightPromise = tick;
  };

  const start = (): void => {
    if (running) {
      return;
    }
    running = true;
    abortController = new AbortController();
    notifyState();
    scheduleNextPoll();
  };

  const stop = async (): Promise<void> => {
    if (!running) {
      return;
    }
    running = false;
    abortController?.abort(new Error("Poller stopped"));
    const pending = inFlightPromise;
    if (pending !== null) {
      await pending;
    }
    abortController = null;
    notifyState();
  };

  return {
    start,
    stop,
    getState,
  };
};
