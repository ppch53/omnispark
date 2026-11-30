import type { AppDeps } from "../deps.js";

const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** §12.4: process due r2_delete_outbox rows; no-op without a store. */
export async function processR2Outbox(deps: AppDeps): Promise<number> {
  if (!deps.objectStore) return 0;
  const now = deps.clock.now();
  const due = deps.db
    .prepare("SELECT * FROM r2_delete_outbox WHERE next_attempt_at <= ? ORDER BY id LIMIT 50")
    .all(now) as {
    id: number;
    object_key: string;
    attachment_id: string | null;
    attempts: number;
  }[];
  let processed = 0;
  for (const row of due) {
    // re-check: if the attachment still has references, drop the row without deleting
    if (row.attachment_id) {
      const refs = deps.db
        .prepare("SELECT COUNT(*) AS n FROM message_attachments WHERE attachment_id = ?")
        .get(row.attachment_id) as { n: number };
      const att = deps.db
        .prepare("SELECT status FROM attachments WHERE id = ?")
        .get(row.attachment_id) as { status: string } | undefined;
      if (refs.n > 0 || (att && att.status !== "deleted")) {
        deps.db.prepare("DELETE FROM r2_delete_outbox WHERE id = ?").run(row.id);
        continue;
      }
    }
    try {
      await deps.objectStore.deleteObject(row.object_key);
      deps.db.prepare("DELETE FROM r2_delete_outbox WHERE id = ?").run(row.id);
      processed++;
    } catch (e) {
      const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(row.attempts, 20));
      deps.db
        .prepare("UPDATE r2_delete_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?")
        .run(now + backoff, String(e instanceof Error ? e.message : e).slice(0, 200), row.id);
    }
  }
  return processed;
}
