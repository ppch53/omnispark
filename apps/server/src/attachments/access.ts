import type { Db } from "../db/database.js";
import type { AttachmentRow } from "../sync/serialize.js";

export type AttachmentAccess =
  | { ok: true; capAt: number | null }
  | { ok: false; reason: "not_found" | "not_ready" | "expired" };

interface RefRow {
  msg_deleted_at: number | null;
  conv_deleted_at: number | null;
  type: string;
  expires_at: number | null;
}

/**
 * Owner-only attachment access with selection-expiry semantics:
 * an attachment referenced solely by expired selections is `expired` (410),
 * one referenced only by deleted/unknown rows is `not_found`. `capAt` caps
 * any derived credential lifetime at the latest live selection expiry.
 */
export function checkAttachmentAccess(
  db: Db,
  row: AttachmentRow | undefined,
  userId: string,
  now: number,
  opts: { requireReady: boolean },
): AttachmentAccess {
  if (!row || row.user_id !== userId || row.status === "deleted") return { ok: false, reason: "not_found" };
  if (opts.requireReady && row.status !== "ready") return { ok: false, reason: "not_ready" };
  const refs = db
    .prepare(
      `SELECT m.deleted_at AS msg_deleted_at, c.deleted_at AS conv_deleted_at, c.type, c.expires_at
       FROM message_attachments ma
       JOIN messages m ON m.id = ma.message_id
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ma.attachment_id = ?`,
    )
    .all(row.id) as RefRow[];
  if (refs.length === 0) return { ok: true, capAt: null };
  const live = refs.filter(
    (r) =>
      r.msg_deleted_at == null &&
      r.conv_deleted_at == null &&
      !(r.type === "selection" && r.expires_at != null && r.expires_at <= now),
  );
  if (live.length === 0) {
    const hasExpiredSelection = refs.some(
      (r) => r.conv_deleted_at == null && r.type === "selection" && r.expires_at != null && r.expires_at <= now,
    );
    return { ok: false, reason: hasExpiredSelection ? "expired" : "not_found" };
  }
  const uncapped = live.some((r) => r.type !== "selection" || r.expires_at == null);
  if (uncapped) return { ok: true, capAt: null };
  return { ok: true, capAt: Math.max(...live.map((r) => r.expires_at!)) };
}
