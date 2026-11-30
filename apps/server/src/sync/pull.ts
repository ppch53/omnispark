import { SYNC_PUSH_LIMITS, SyncPullQuerySchema } from "@omnispark/shared";
import type { Db } from "../db/database.js";
import { getMeta } from "../db/migrations.js";
import { ApiException } from "../lib/errors.js";
import {
  getSyncState,
  toConversation,
  toMessages,
  toPreferences,
  type ConversationRow,
  type MessageRow,
  type PreferencesRow,
} from "./serialize.js";
import type { Conversation, Message, UserPreferences } from "@omnispark/shared";

const SOFT_CAP = SYNC_PUSH_LIMITS.PULL_SOFT_MAX_BYTES;

interface Candidate {
  version: number;
  kind: "conversation" | "message" | "preferences";
  conv?: ConversationRow;
  msg?: MessageRow;
  prefs?: PreferencesRow;
}

export interface PullResult {
  mode: "delta" | "full";
  syncEpoch: string;
  snapshotCursor: number | null;
  nextCursor: number;
  minValidCursor: number;
  resetRequired: boolean;
  serverTime: number;
  hasMore: boolean;
  conversations: Conversation[];
  messages: Message[];
  preferences: UserPreferences | null;
}

export function pullSync(
  db: Db,
  userId: string,
  rawQuery: Record<string, string | undefined>,
  now: number,
): PullResult {
  const parsed = SyncPullQuerySchema.safeParse(rawQuery);
  if (!parsed.success) throw new ApiException(400, "invalid_request");
  const q = parsed.data;
  const epoch = getMeta(db, "sync_epoch")!;
  const state = getSyncState(db, userId);
  const { latestCursor, minValidCursor } = state;

  // consistent snapshot: everything below reads within this synchronous section
  if (q.mode === "delta") {
    if (q.syncEpoch !== epoch || q.cursor < minValidCursor || q.cursor > latestCursor) {
      return {
        mode: "delta",
        syncEpoch: epoch,
        snapshotCursor: null,
        nextCursor: q.cursor,
        minValidCursor,
        resetRequired: true,
        serverTime: now,
        hasMore: false,
        conversations: [],
        messages: [],
        preferences: null,
      };
    }
    return pageRows(db, userId, q.cursor, null, now, q.limit, false, epoch, minValidCursor, latestCursor);
  }

  // full mode
  let snapshotCursor: number;
  if (q.snapshotCursor === undefined) {
    if (q.cursor !== 0) throw new ApiException(400, "invalid_request");
    snapshotCursor = latestCursor;
  } else {
    if (q.syncEpoch !== epoch || q.snapshotCursor > latestCursor) {
      return {
        mode: "full",
        syncEpoch: epoch,
        snapshotCursor: q.snapshotCursor,
        nextCursor: q.cursor,
        minValidCursor,
        resetRequired: true,
        serverTime: now,
        hasMore: false,
        conversations: [],
        messages: [],
        preferences: null,
      };
    }
    snapshotCursor = q.snapshotCursor;
  }
  return pageRows(db, userId, q.cursor, snapshotCursor, now, q.limit, true, epoch, minValidCursor, latestCursor);
}

function pageRows(
  db: Db,
  userId: string,
  cursor: number,
  snapshotCursor: number | null,
  now: number,
  limit: number,
  activeOnly: boolean,
  epoch: string,
  minValidCursor: number,
  latestCursor: number,
): PullResult {
  const upperSql = snapshotCursor != null ? "AND version <= ?" : "";
  const upperArgs = snapshotCursor != null ? [snapshotCursor] : [];

  let convRows: ConversationRow[];
  let msgRows: MessageRow[];
  if (activeOnly) {
    convRows = db
      .prepare(
        `SELECT * FROM conversations WHERE user_id = ? AND version > ? ${upperSql}
         AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY version LIMIT ?`,
      )
      .all(userId, cursor, ...upperArgs, now, limit + 1) as ConversationRow[];
    msgRows = db
      .prepare(
        `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = ? AND m.version > ? ${upperSql.replaceAll("version", "m.version")}
         AND m.deleted_at IS NULL AND c.deleted_at IS NULL AND (c.expires_at IS NULL OR c.expires_at > ?)
         ORDER BY m.version LIMIT ?`,
      )
      .all(userId, cursor, ...upperArgs, now, limit + 1) as MessageRow[];
  } else {
    convRows = db
      .prepare(
        `SELECT * FROM conversations WHERE user_id = ? AND version > ? ${upperSql}
         AND NOT (type = 'selection' AND deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?)
         ORDER BY version LIMIT ?`,
      )
      .all(userId, cursor, ...upperArgs, now, limit + 1) as ConversationRow[];
    msgRows = db
      .prepare(
        `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE m.user_id = ? AND m.version > ? ${upperSql.replaceAll("version", "m.version")}
         AND NOT (c.type = 'selection' AND c.deleted_at IS NULL AND c.expires_at IS NOT NULL AND c.expires_at <= ?)
         ORDER BY m.version LIMIT ?`,
      )
      .all(userId, cursor, ...upperArgs, now, limit + 1) as MessageRow[];
  }
  const prefsRow = db
    .prepare(
      `SELECT * FROM user_preferences WHERE user_id = ? AND version > ? ${snapshotCursor != null ? "AND version <= ?" : ""}`,
    )
    .get(userId, cursor, ...upperArgs) as PreferencesRow | undefined;

  const candidates: Candidate[] = [
    ...convRows.map((row): Candidate => ({ version: row.version, kind: "conversation", conv: row })),
    ...msgRows.map((row): Candidate => ({ version: row.version, kind: "message", msg: row })),
    ...(prefsRow ? [{ version: prefsRow.version, kind: "preferences" as const, prefs: prefsRow }] : []),
  ].sort((a, b) => a.version - b.version);

  const included: Candidate[] = [];
  let sizeBytes = 0;
  for (const cand of candidates) {
    if (included.length >= limit) break;
    const rowSize = candidateSize(db, cand);
    // stop before the cumulative size would exceed the soft cap, but always
    // include at least one row
    if (included.length > 0 && sizeBytes + rowSize > SOFT_CAP) break;
    included.push(cand);
    sizeBytes += rowSize;
  }

  const hasMore = included.length < candidates.length;
  const lastVersion = included.length > 0 ? included[included.length - 1]!.version : null;

  const convOut = included.filter((c) => c.kind === "conversation").map((c) => toConversation(c.conv!));
  const msgOut = toMessages(
    db,
    included.filter((c) => c.kind === "message").map((c) => c.msg!),
  );
  const prefsCand = included.find((c) => c.kind === "preferences");

  let nextCursor: number;
  if (activeOnly) {
    nextCursor = hasMore && lastVersion != null ? lastVersion : snapshotCursor!;
  } else {
    nextCursor = hasMore && lastVersion != null ? lastVersion : latestCursor;
  }

  return {
    mode: activeOnly ? "full" : "delta",
    syncEpoch: epoch,
    snapshotCursor: activeOnly ? snapshotCursor : null,
    nextCursor,
    minValidCursor,
    resetRequired: false,
    serverTime: now,
    hasMore,
    conversations: convOut,
    messages: msgOut,
    preferences: prefsCand ? toPreferences(prefsCand.prefs!) : null,
  };
}

function candidateSize(db: Db, cand: Candidate): number {
  if (cand.kind === "conversation") return Buffer.byteLength(JSON.stringify(toConversation(cand.conv!)), "utf8");
  if (cand.kind === "message") return Buffer.byteLength(JSON.stringify(toMessages(db, [cand.msg!])[0]), "utf8");
  return Buffer.byteLength(JSON.stringify(toPreferences(cand.prefs!)), "utf8");
}
