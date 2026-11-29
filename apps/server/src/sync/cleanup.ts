import type { AppDeps } from "../deps.js";
import { nextVersion } from "../db/migrations.js";
import { immediate } from "../db/database.js";
import { enqueueUnreferencedAttachments, enqueueAttachmentDeletion } from "../attachments/outbox.js";
import { getSyncState, type ConversationRow } from "./serialize.js";
import { broadcastDelta } from "./broadcast.js";

const ATTACHMENT_ORPHAN_AGE_MS = 24 * 3600 * 1000;

/**
 * §10.5 — expiry cleanup. Pure function of (deps, now) so the post-restore
 * hook can call it too. Single IMMEDIATE tx; per-user broadcasts after commit.
 */
export function runExpiryCleanupTx(deps: AppDeps): { purged: number } {
  const now = deps.clock.now();
  const outcome = immediate(deps.db, () => {
    const expired = deps.db
      .prepare(
        "SELECT * FROM conversations WHERE type = 'selection' AND deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .all(now) as ConversationRow[];

    const perUser = new Map<string, { fromCursor: number; conversationIds: string[] }>();
    // capture each user's pre-tx cursor before allocating that user's first version
    const cursorBefore = new Map<string, number>();
    for (const row of expired) {
      if (!cursorBefore.has(row.user_id)) {
        cursorBefore.set(row.user_id, getSyncState(deps.db, row.user_id).latestCursor);
      }
    }
    for (const row of expired) {
      const attachmentIds = (
        deps.db
          .prepare(
            "SELECT DISTINCT ma.attachment_id AS id FROM message_attachments ma JOIN messages m ON m.id = ma.message_id WHERE m.conversation_id = ?",
          )
          .all(row.id) as { id: string }[]
      ).map((a) => a.id);
      deps.db
        .prepare("DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)")
        .run(row.id);
      deps.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(row.id);
      enqueueUnreferencedAttachments(deps.db, attachmentIds, now);
      const version = nextVersion(deps.db, row.user_id);
      deps.db
        .prepare(
          "UPDATE conversations SET title = '', source_app = NULL, deleted_at = ?, purged_at = ?, version = ? WHERE id = ?",
        )
        .run(now, now, version, row.id);
      const entry = perUser.get(row.user_id) ?? {
        fromCursor: cursorBefore.get(row.user_id)!,
        conversationIds: [],
      };
      entry.conversationIds.push(row.id);
      perUser.set(row.user_id, entry);
    }

    // stale pending/verifying attachments (> 24 h)
    const staleAttachments = deps.db
      .prepare(
        "SELECT id FROM attachments WHERE status IN ('pending','verifying') AND created_at <= ?",
      )
      .all(now - ATTACHMENT_ORPHAN_AGE_MS) as { id: string }[];
    for (const { id } of staleAttachments) enqueueAttachmentDeletion(deps.db, id, now);

    // orphan ready attachments (zero references, older than 24 h)
    const orphans = deps.db
      .prepare(
        `SELECT a.id FROM attachments a
         WHERE a.status = 'ready' AND a.created_at <= ?
         AND NOT EXISTS (SELECT 1 FROM message_attachments ma WHERE ma.attachment_id = a.id)`,
      )
      .all(now - ATTACHMENT_ORPHAN_AGE_MS) as { id: string }[];
    for (const { id } of orphans) enqueueAttachmentDeletion(deps.db, id, now);

    return { perUser, purged: expired.length };
  });

  for (const [userId, entry] of outcome.perUser) {
    broadcastDelta(deps, userId, entry.fromCursor, {
      conversationIds: entry.conversationIds,
      messageIds: [],
      preferencesChanged: false,
    });
  }
  return { purged: outcome.purged };
}
