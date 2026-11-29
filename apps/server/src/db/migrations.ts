import type { Db } from "./database.js";
import { randomUUID } from "node:crypto";

const MIGRATIONS: { id: string; sql: string }[] = [
  {
    id: "001_initial",
    sql: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL, avatar_url TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin','member')), is_bootstrap INTEGER NOT NULL DEFAULT 0,
  access_key_hash TEXT UNIQUE, access_key_created_at INTEGER, disabled_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE user_sync_state (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  latest_cursor INTEGER NOT NULL DEFAULT 0, min_valid_cursor INTEGER NOT NULL DEFAULT 0);
CREATE TABLE oauth_identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, subject), UNIQUE (user_id, provider));
CREATE TABLE oauth_challenges (id TEXT PRIMARY KEY, upstream_state_hash TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
  redirect_kind TEXT NOT NULL CHECK (redirect_kind IN ('web','app')), platform TEXT NOT NULL,
  client_code_challenge TEXT, client_state TEXT, app_callback_mode TEXT, loopback_port INTEGER,
  invite_code TEXT, web_binding_hash TEXT, upstream_code_verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE TABLE oauth_exchange_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL, client_code_challenge TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE TABLE invites (id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, note TEXT NOT NULL DEFAULT '', max_uses INTEGER NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, revoked_at INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE device_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('web','native')), device_name TEXT NOT NULL, platform TEXT NOT NULL,
  created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER, revoke_reason TEXT);
CREATE TABLE access_tokens (token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL);
CREATE TABLE refresh_tokens (token_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('active','consumed')), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE TABLE ws_tickets (ticket_hash TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL, consumed_at INTEGER);
CREATE TABLE device_pairings (id TEXT PRIMARY KEY, device_code_hash TEXT NOT NULL UNIQUE, user_code TEXT NOT NULL,
  device_name TEXT NOT NULL, platform TEXT NOT NULL, requested_ip TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','consumed')),
  approved_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  last_poll_at INTEGER, decided_at INTEGER, consumed_at INTEGER);
CREATE INDEX device_pairings_user_code ON device_pairings(user_code);
CREATE TABLE providers (id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, kind TEXT NOT NULL, route_mode TEXT NOT NULL, base_url TEXT, api_key_enc TEXT, api_key_hint TEXT,
  models_json TEXT NOT NULL, shared_with_members INTEGER NOT NULL DEFAULT 0, shared_model_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE conversations (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('chat','selection')), title TEXT NOT NULL DEFAULT '', provider_id TEXT, model_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, promoted_at INTEGER, source_platform TEXT, source_app TEXT,
  selection_preset_id TEXT, version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  deleted_at INTEGER, purged_at INTEGER);
CREATE INDEX conversations_user_version ON conversations(user_id, version);
CREATE INDEX conversations_expiry ON conversations(type, expires_at) WHERE deleted_at IS NULL;
CREATE TABLE messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL, role TEXT NOT NULL, content_markdown TEXT NOT NULL, rich_doc_json TEXT, quote_json TEXT,
  reasoning TEXT, citations_json TEXT NOT NULL DEFAULT '[]', model_id TEXT, status TEXT NOT NULL, error_message TEXT,
  version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
CREATE INDEX messages_user_version ON messages(user_id, version);
CREATE INDEX messages_conversation ON messages(conversation_id);
CREATE TABLE message_attachments (message_id TEXT NOT NULL, attachment_id TEXT NOT NULL, position INTEGER NOT NULL,
  PRIMARY KEY (message_id, attachment_id));
CREATE INDEX message_attachments_attachment ON message_attachments(attachment_id);
CREATE TABLE user_preferences (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, doc_json TEXT NOT NULL,
  version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE attachments (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','verifying','ready','deleted')),
  filename TEXT NOT NULL, mime_type TEXT NOT NULL, declared_size INTEGER NOT NULL, size_bytes INTEGER, sha256 TEXT,
  staging_key TEXT NOT NULL, r2_key TEXT, etag TEXT, extracted_text TEXT, width INTEGER, height INTEGER,
  created_at INTEGER NOT NULL, verifying_at INTEGER, ready_at INTEGER, deleted_at INTEGER);
CREATE TABLE idempotency_keys (user_id TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, scope, key));
CREATE TABLE r2_delete_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, object_key TEXT NOT NULL, attachment_id TEXT,
  enqueued_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT);
CREATE TABLE usage_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  prompt_tokens INTEGER, completion_tokens INTEGER, reasoning_tokens INTEGER, latency_ms INTEGER NOT NULL, error_code TEXT, created_at INTEGER NOT NULL);
`,
  },
  {
    id: "002_attachment_verify_claim",
    sql: `ALTER TABLE attachments ADD COLUMN verify_claim TEXT;`,
  },
];

export function migrate(db: Db): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const applied = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as { id: string }[]).map((r) => r.id),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)").run(
        m.id,
        Date.now(),
      );
      if (m.id === "001_initial") {
        db.prepare("INSERT INTO meta (key, value) VALUES ('sync_epoch', ?)").run(randomUUID());
      }
    })();
  }
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/** Version allocation helper; must be called inside an IMMEDIATE transaction. */
export function nextVersion(db: Db, userId: string): number {
  const row = db
    .prepare(
      "UPDATE user_sync_state SET latest_cursor = latest_cursor + 1 WHERE user_id = ? RETURNING latest_cursor",
    )
    .get(userId) as { latest_cursor: number } | undefined;
  if (!row) throw new Error(`user_sync_state missing for user ${userId}`);
  return row.latest_cursor;
}

export function createUserSyncState(db: Db, userId: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO user_sync_state (user_id, latest_cursor, min_valid_cursor) VALUES (?, 0, 0)",
  ).run(userId);
}
