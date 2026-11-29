import type { Db } from "../db/database.js";
import type { AttachmentRow } from "../sync/serialize.js";

/**
 * §12.4 — inside the caller's transaction: if the attachment has zero
 * message_attachments references, mark it deleted and enqueue outbox rows for
 * the staging key and the final r2 key (when set). The processing job lands in
 * the attachments phase.
 */
export function enqueueAttachmentDeletion(db: Db, attachmentId: string, now: number): void {
  const refs = db
    .prepare("SELECT 1 FROM message_attachments WHERE attachment_id = ? LIMIT 1")
    .get(attachmentId);
  if (refs) return;
  const row = db.prepare("SELECT * FROM attachments WHERE id = ?").get(attachmentId) as
    | AttachmentRow
    | undefined;
  if (!row || row.status === "deleted") return;
  db.prepare("UPDATE attachments SET status = 'deleted', deleted_at = ? WHERE id = ?").run(now, attachmentId);
  const keys = [row.staging_key, row.r2_key].filter((k): k is string => k != null);
  const insert = db.prepare(
    "INSERT INTO r2_delete_outbox (object_key, attachment_id, enqueued_at, next_attempt_at) VALUES (?, ?, ?, ?)",
  );
  for (const key of keys) insert.run(key, attachmentId, now, now);
}

/** Enqueue deletion for any attachment of `attachmentIds` that became unreferenced. */
export function enqueueUnreferencedAttachments(db: Db, attachmentIds: string[], now: number): void {
  for (const id of new Set(attachmentIds)) {
    enqueueAttachmentDeletion(db, id, now);
  }
}
