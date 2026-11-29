import type { AppDeps } from "./deps.js";
import { immediate } from "./db/database.js";
import { runExpiryCleanupTx } from "./sync/cleanup.js";
import { runTombstoneGcTx } from "./sync/gc.js";
import { processR2Outbox as runOutbox } from "./attachments/outbox-job.js";
import { createBackup } from "./backup/backup.js";

export interface Jobs {
  runExpiryCleanup(): Promise<{ purged: number }>;
  runTombstoneGc(): Promise<{ deleted: number }>;
  processR2Outbox(): Promise<{ processed: number }>;
  runBackup(): Promise<{ key: string; sizeBytes: number; createdAt: number } | null>;
  housekeeping(): Promise<{ purged: Record<string, number> }>;
}

export function createJobs(deps: AppDeps): Jobs {
  return {
    async runExpiryCleanup() {
      return runExpiryCleanupTx(deps);
    },
    async runTombstoneGc() {
      return runTombstoneGcTx(deps);
    },
    async processR2Outbox() {
      return { processed: await runOutbox(deps) };
    },
    async runBackup() {
      if (!deps.objectStore) return null;
      return createBackup(deps);
    },
    async housekeeping() {
      const now = deps.clock.now();
      const purged: Record<string, number> = {};
      immediate(deps.db, () => {
        purged.idempotency_keys = deps.db
          .prepare("DELETE FROM idempotency_keys WHERE created_at < ?")
          .run(now - 24 * 3600 * 1000).changes;
        purged.oauth_challenges = deps.db
          .prepare("DELETE FROM oauth_challenges WHERE consumed_at IS NOT NULL OR expires_at <= ?")
          .run(now).changes;
        purged.oauth_exchange_codes = deps.db
          .prepare("DELETE FROM oauth_exchange_codes WHERE consumed_at IS NOT NULL OR expires_at <= ?")
          .run(now).changes;
        purged.ws_tickets = deps.db
          .prepare("DELETE FROM ws_tickets WHERE consumed_at IS NOT NULL OR expires_at <= ?")
          .run(now).changes;
        purged.access_tokens = deps.db
          .prepare("DELETE FROM access_tokens WHERE expires_at <= ?")
          .run(now).changes;
        purged.refresh_tokens = deps.db
          .prepare("DELETE FROM refresh_tokens WHERE expires_at <= ?")
          .run(now).changes;
        purged.device_pairings = deps.db
          .prepare("DELETE FROM device_pairings WHERE expires_at <= ?")
          .run(now - 3600 * 1000).changes;
      });
      return { purged };
    },
  };
}
