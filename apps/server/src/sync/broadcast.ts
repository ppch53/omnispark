import { SYNC_PUSH_LIMITS } from "@omnispark/shared";
import type { AppDeps } from "../deps.js";
import {
  getSyncState,
  toConversation,
  toMessages,
  toPreferences,
  type ConversationRow,
  type MessageRow,
  type PreferencesRow,
} from "./serialize.js";

export interface ChangedEntities {
  conversationIds: string[];
  messageIds: string[];
  preferencesChanged: boolean;
}

/**
 * Broadcast a sync:delta frame to all of the user's sockets with the final
 * serialized state of every changed row. Falls back to sync:hint when the
 * serialized frame exceeds WS_DELTA_MAX_BYTES. Must be called AFTER commit.
 */
export function broadcastDelta(
  deps: AppDeps,
  userId: string,
  fromCursor: number,
  changed: ChangedEntities,
): void {
  const conversations = changed.conversationIds.map((id) => {
    const row = deps.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow;
    return toConversation(row);
  });
  const messageRows = changed.messageIds.map(
    (id) => deps.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow,
  );
  const messages = toMessages(deps.db, messageRows);
  let preferences = null;
  if (changed.preferencesChanged) {
    const row = deps.db.prepare("SELECT * FROM user_preferences WHERE user_id = ?").get(userId) as
      | PreferencesRow
      | undefined;
    if (row) preferences = toPreferences(row);
  }
  const cursor = getSyncState(deps.db, userId).latestCursor;
  const frame = {
    type: "sync:delta" as const,
    fromCursor,
    cursor,
    conversations,
    messages,
    preferences,
  };
  if (Buffer.byteLength(JSON.stringify(frame), "utf8") > SYNC_PUSH_LIMITS.WS_DELTA_MAX_BYTES) {
    deps.hub.sendToUser(userId, { type: "sync:hint", latestCursor: cursor });
    return;
  }
  deps.hub.sendToUser(userId, frame);
}
