import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { runMigrations } from "./migrations.js";

export const DB_FILENAME = "pulsegram.sqlite";

export interface PulsegramDatabase {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly transaction: <T>(fn: () => T) => T;
  readonly close: () => void;
}

export const getDatabasePath = (dataDir: string): string =>
  path.join(dataDir, DB_FILENAME);

export const openPulsegramDatabase = (
  dataDirOrMemory: string,
  options?: { readonly checkpointOnClose?: boolean | undefined }
): PulsegramDatabase => {
  const isMemory = dataDirOrMemory === ":memory:";
  const dbPath = isMemory ? ":memory:" : getDatabasePath(dataDirOrMemory);
  const checkpointOnClose = options?.checkpointOnClose ?? true;

  if (!isMemory) {
    mkdirSync(dataDirOrMemory, { recursive: true });
  }

  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");

  const schemaVersion = runMigrations(db);
  let closed = false;

  const transaction = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction already aborted
      }
      throw error;
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    if (!isMemory && checkpointOnClose) {
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        // Best-effort checkpoint on shutdown
      }
    }
    db.close();
  };

  return {
    db,
    dbPath,
    schemaVersion,
    transaction,
    close,
  };
};
