import { randomUUID } from "node:crypto";
import type { AppDeps } from "../deps.js";
import { runExpiryCleanupTx } from "../sync/cleanup.js";

/**
 * Startup hook after a DB restore: expiry cleanup → rotate sync_epoch →
 * clear idempotency keys → clear the restore_pending flag.
 */
export function runPostRestoreHookIfPending(deps: AppDeps): boolean {
  const row = deps.db.prepare("SELECT value FROM meta WHERE key = 'restore_pending'").get() as
    | { value: string }
    | undefined;
  if (!row) return false;
  const { purged } = runExpiryCleanupTx(deps);
  const newEpoch = randomUUID();
  deps.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('sync_epoch', ?)").run(newEpoch);
  const idem = deps.db.prepare("DELETE FROM idempotency_keys").run();
  deps.db.prepare("DELETE FROM meta WHERE key = 'restore_pending'").run();
  deps.logger.info(
    `post-restore hook: cleaned ${purged} expired selections, rotated sync epoch, cleared ${idem.changes} idempotency keys`,
  );
  return true;
}
