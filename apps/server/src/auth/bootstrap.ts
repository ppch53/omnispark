import type { Db } from "../db/database.js";
import { immediate } from "../db/database.js";
import { createUserSyncState } from "../db/migrations.js";
import type { AppConfig } from "../config.js";
import type { Clock } from "../clock.js";
import { hashAccessKey, randomId } from "../lib/crypto.js";

/** Create the bootstrap admin if no admin exists. Idempotent. */
export function bootstrapAdmin(db: Db, clock: Clock, config: AppConfig): void {
  immediate(db, () => {
    const existing = db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get();
    if (existing) return;
    if (!config.bootstrapAdminEmail || !config.bootstrapAdminAccessKey) {
      throw new Error(
        "No admin exists and BOOTSTRAP_ADMIN_EMAIL/BOOTSTRAP_ADMIN_ACCESS_KEY are not both set",
      );
    }
    if (config.bootstrapAdminAccessKey.length < 32) {
      throw new Error("BOOTSTRAP_ADMIN_ACCESS_KEY must be at least 32 characters");
    }
    const now = clock.now();
    const id = randomId();
    const displayName = (config.bootstrapAdminEmail.split("@")[0] ?? "admin").slice(0, 64) || "admin";
    db.prepare(
      `INSERT INTO users (id, email, display_name, avatar_url, role, is_bootstrap, access_key_hash, access_key_created_at, created_at)
       VALUES (?, ?, ?, NULL, 'admin', 1, ?, ?, ?)`,
    ).run(
      id,
      config.bootstrapAdminEmail,
      displayName,
      hashAccessKey(config.accessKeyPepper, config.bootstrapAdminAccessKey),
      now,
      now,
    );
    createUserSyncState(db, id);
  });
}
