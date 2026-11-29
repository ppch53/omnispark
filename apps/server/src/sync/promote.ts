import type { AppDeps } from "../deps.js";
import { nextVersion } from "../db/migrations.js";
import { immediate } from "../db/database.js";
import { ApiException } from "../lib/errors.js";
import {
  classifyConversation,
  getSyncState,
  toConversation,
  type ConversationRow,
} from "./serialize.js";
import { broadcastDelta } from "./broadcast.js";
import type { Conversation } from "@omnispark/shared";

export function handlePromote(deps: AppDeps, userId: string, id: string): { conversation: Conversation; latestCursor: number } {
  const now = deps.clock.now();
  const outcome = immediate(deps.db, () => {
    const row = deps.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as
      | ConversationRow
      | undefined;
    const cls = classifyConversation(row, userId, now);
    if (cls === "expired") throw new ApiException(410, "selection_expired");
    if (cls !== "active") throw new ApiException(404, "not_found");
    if (row!.type === "chat") {
      return { row: row!, bumped: false, fromCursor: 0 };
    }
    const fromCursor = getSyncState(deps.db, userId).latestCursor;
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare("UPDATE conversations SET type = 'chat', expires_at = NULL, promoted_at = ?, updated_at = ?, version = ? WHERE id = ?")
      .run(now, now, version, id);
    const fresh = deps.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow;
    return { row: fresh, bumped: true, fromCursor };
  });
  if (outcome.bumped) {
    broadcastDelta(deps, userId, outcome.fromCursor, {
      conversationIds: [id],
      messageIds: [],
      preferencesChanged: false,
    });
  }
  return {
    conversation: toConversation(outcome.row),
    latestCursor: getSyncState(deps.db, userId).latestCursor,
  };
}
