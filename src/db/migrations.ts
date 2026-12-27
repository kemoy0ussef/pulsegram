import type { DatabaseSync } from "node:sqlite";

export const LATEST_SCHEMA_VERSION = 2;

const MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS bot_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS receivers (
  user_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  registered_at INTEGER NOT NULL,
  muted_until_ms INTEGER
);

CREATE TABLE IF NOT EXISTS registration_attempts (
  user_id INTEGER PRIMARY KEY,
  awaiting_password INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until_ms INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL UNIQUE,
  telegram_message_id INTEGER,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'timed_out', 'cancelled')),
  text TEXT NOT NULL,
  source TEXT,
  options_json TEXT,
  allow_unreplied INTEGER NOT NULL DEFAULT 1,
  correlation_id TEXT,
  answer_text TEXT,
  answer_value TEXT,
  answer_source TEXT CHECK (answer_source IS NULL OR answer_source IN ('button', 'reply', 'unreplied')),
  answer_message_id INTEGER,
  answered_at INTEGER,
  expires_at INTEGER,
  edit_on_close INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  telegram_message_id INTEGER,
  chat_id INTEGER NOT NULL,
  reply_to_message_id INTEGER,
  text TEXT,
  parse_mode TEXT,
  severity TEXT CHECK (severity IS NULL OR severity IN ('info', 'success', 'warn', 'error', 'critical')),
  source TEXT,
  title TEXT,
  fields_json TEXT,
  attachments_json TEXT,
  prompt_id TEXT REFERENCES prompts(id) ON DELETE SET NULL,
  silent INTEGER NOT NULL DEFAULT 0,
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dedupe_state (
  chat_id INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL,
  last_sent_at INTEGER NOT NULL,
  cooldown_ms INTEGER NOT NULL,
  suppressed_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_receivers_username ON receivers(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_messages_tg_id ON messages(telegram_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_chat_tg_id ON messages(chat_id, telegram_message_id);
CREATE INDEX IF NOT EXISTS idx_messages_prompt_id ON messages(prompt_id);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_created_at ON messages(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompts_status ON prompts(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_prompts_chat_status ON prompts(chat_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_prompts_tg_msg ON prompts(telegram_message_id);
CREATE INDEX IF NOT EXISTS idx_prompts_chat_tg_msg ON prompts(chat_id, telegram_message_id);
`;

const MIGRATION_V2_SQL = `
CREATE TABLE IF NOT EXISTS user_state (
  user_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_user_state_user_id ON user_state(user_id);
`;

const getUserVersion = (db: DatabaseSync): number => {
  const row = db.prepare("PRAGMA user_version").get();
  if (
    typeof row === "object" &&
    row !== null &&
    "user_version" in row &&
    typeof row.user_version === "number"
  ) {
    return row.user_version;
  }
  return 0;
};

export const runMigrations = (db: DatabaseSync): number => {
  let currentVersion = getUserVersion(db);
  if (currentVersion < 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATION_V1_SQL);
      db.exec("PRAGMA user_version = 1");
      db.exec("COMMIT");
      currentVersion = 1;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (currentVersion < 2) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(MIGRATION_V2_SQL);
      db.exec("PRAGMA user_version = 2");
      db.exec("COMMIT");
      currentVersion = 2;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return currentVersion;
};
