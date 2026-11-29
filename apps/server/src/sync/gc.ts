import { TOMBSTONE_RETENTION_MS } from "@omnispark/shared";
import type { AppDeps } from "../deps.js";
import { immediate } from "../db/database.js";

/**
 * §10.6 — tombstone GC (daily). Physically deletes tombstones older than the
 * retention window and raises each user's min_valid_cursor to the max version
 * of the deleted rows. Also performs the auth-table housekeeping purges.
 */
export function runTombstoneGcTx(deps: AppDeps): { deleted: number } {
  const now = deps.clock.now();
  const cutoff = now - TOMBSTONE_RETENTION_MS;
  return immediate(deps.db, () => {
    const convRows = deps.db
      .prepare("SELECT user_id, MAX(version) AS mv, COUNT(*) AS c FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ? GROUP BY user_id")
      .all(cutoff) as { user_id: string; mv: number; c: number }[];
    const msgRows = deps.db
      .prepare("SELECT user_id, MAX(version) AS mv, COUNT(*) AS c FROM messages WHERE deleted_at IS NOT NULL AND deleted_at <= ? GROUP BY user_id")
      .all(cutoff) as { user_id: string; mv: number; c: number }[];

    let deleted = 0;
    const perUser = new Map<string, number>();
    for (const r of convRows) {
      perUser.set(r.user_id, Math.max(perUser.get(r.user_id) ?? 0, r.mv));
    }
    for (const r of msgRows) {
      perUser.set(r.user_id, Math.max(perUser.get(r.user_id) ?? 0, r.mv));
    }

    deleted += deps.db.prepare("DELETE FROM messages WHERE deleted_at IS NOT NULL AND deleted_at <= ?").run(cutoff).changes;
    deleted += deps.db.prepare("DELETE FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ?").run(cutoff).changes;

    for (const [userId, maxVersion] of perUser) {
      deps.db
        .prepare("UPDATE user_sync_state SET min_valid_cursor = MAX(min_valid_cursor, ?) WHERE user_id = ?")
        .run(maxVersion, userId);
    }

    // housekeeping purges (same scope as the housekeeping job)
    deps.db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?").run(now - 24 * 3600 * 1000);
    deps.db.prepare("DELETE FROM oauth_challenges WHERE consumed_at IS NOT NULL OR expires_at <= ?").run(now);
    deps.db.prepare("DELETE FROM oauth_exchange_codes WHERE consumed_at IS NOT NULL OR expires_at <= ?").run(now);
    deps.db.prepare("DELETE FROM ws_tickets WHERE consumed_at IS NOT NULL OR expires_at <= ?").run(now);
    deps.db.prepare("DELETE FROM access_tokens WHERE expires_at <= ?").run(now);
    deps.db.prepare("DELETE FROM refresh_tokens WHERE expires_at <= ?").run(now);
    deps.db.prepare("DELETE FROM device_pairings WHERE expires_at <= ?").run(now - 3600 * 1000);

    return { deleted };
  });
}
