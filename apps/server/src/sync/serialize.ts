import type { Db } from "../db/database.js";
import type {
  Attachment,
  Conversation,
  Message,
  UserPreferences,
} from "@omnispark/shared";
import { UserPreferencesSchema } from "@omnispark/shared";

export interface ConversationRow {
  id: string;
  user_id: string;
  type: "chat" | "selection";
  title: string;
  provider_id: string | null;
  model_id: string | null;
  pinned: number;
  expires_at: number | null;
  promoted_at: number | null;
  source_platform: string | null;
  source_app: string | null;
  selection_preset_id: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  purged_at: number | null;
}

export interface MessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: string;
  content_markdown: string;
  rich_doc_json: string | null;
  quote_json: string | null;
  reasoning: string | null;
  citations_json: string;
  model_id: string | null;
  status: string;
  error_message: string | null;
  version: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface PreferencesRow {
  user_id: string;
  doc_json: string;
  version: number;
  updated_at: number;
}

export interface AttachmentRow {
  id: string;
  user_id: string;
  kind: string;
  status: string;
  filename: string;
  mime_type: string;
  declared_size: number;
  size_bytes: number | null;
  sha256: string | null;
  staging_key: string;
  r2_key: string | null;
  etag: string | null;
  extracted_text: string | null;
  width: number | null;
  height: number | null;
  created_at: number;
  verifying_at: number | null;
  verify_claim: string | null;
  ready_at: number | null;
  deleted_at: number | null;
}

export function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    providerId: row.provider_id,
    modelId: row.model_id,
    pinned: row.pinned === 1,
    expiresAt: row.expires_at,
    promotedAt: row.promoted_at,
    sourcePlatform: (row.source_platform as Conversation["sourcePlatform"]) ?? null,
    sourceApp: row.source_app,
    selectionPresetId: row.selection_preset_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    purgedAt: row.purged_at,
  };
}

export function toAttachmentView(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    kind: row.kind as Attachment["kind"],
    status: row.status === "verifying" ? "pending" : (row.status as Attachment["status"]),
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes ?? row.declared_size,
    r2Key: row.status === "ready" ? row.r2_key : null,
    extractedText: row.extracted_text,
    width: row.width,
    height: row.height,
  };
}

export function loadMessageAttachments(db: Db, messageIds: string[]): Map<string, Attachment[]> {
  const map = new Map<string, Attachment[]>();
  if (messageIds.length === 0) return map;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT ma.message_id, ma.position, a.*
       FROM message_attachments ma JOIN attachments a ON a.id = ma.attachment_id
       WHERE ma.message_id IN (${placeholders})
       ORDER BY ma.message_id, ma.position`,
    )
    .all(...messageIds) as (AttachmentRow & { message_id: string; position: number })[];
  for (const row of rows) {
    const list = map.get(row.message_id) ?? [];
    list.push(toAttachmentView(row));
    map.set(row.message_id, list);
  }
  return map;
}

export function toMessage(row: MessageRow, attachments: Attachment[]): Message {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as Message["role"],
    contentMarkdown: row.content_markdown,
    richDocJson: row.rich_doc_json ? (JSON.parse(row.rich_doc_json) as Message["richDocJson"]) : null,
    quote: row.quote_json ? (JSON.parse(row.quote_json) as Message["quote"]) : null,
    attachments,
    reasoning: row.reasoning,
    citations: JSON.parse(row.citations_json) as Message["citations"],
    modelId: row.model_id,
    status: row.status as Message["status"],
    errorMessage: row.error_message,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

export function toMessages(db: Db, rows: MessageRow[]): Message[] {
  const attachMap = loadMessageAttachments(db, rows.map((r) => r.id));
  return rows.map((r) => toMessage(r, attachMap.get(r.id) ?? []));
}

export function toPreferences(row: PreferencesRow): UserPreferences {
  const stored = JSON.parse(row.doc_json) as Record<string, unknown>;
  const merged = { ...stored, version: row.version, updatedAt: row.updated_at };
  return UserPreferencesSchema.parse(merged);
}

export function defaultPreferencesDoc(): Record<string, unknown> {
  const parsed = UserPreferencesSchema.parse({ version: 0, updatedAt: 0 });
  const doc: Record<string, unknown> = { ...parsed } as Record<string, unknown>;
  delete doc.version;
  delete doc.updatedAt;
  return doc;
}

export type ConversationClassification =
  | "absent"
  | "foreign"
  | "tombstone_purged"
  | "tombstone"
  | "expired"
  | "active";

export function classifyConversation(
  row: ConversationRow | undefined,
  userId: string,
  now: number,
): ConversationClassification {
  if (!row) return "absent";
  if (row.user_id !== userId) return "foreign";
  if (row.deleted_at != null) {
    return row.purged_at != null ? "tombstone_purged" : "tombstone";
  }
  if (row.type === "selection" && row.expires_at != null && row.expires_at <= now) return "expired";
  return "active";
}

export function clampClientTime(t: number, now: number): number {
  return Math.min(t, now + 60_000);
}

export function getSyncState(db: Db, userId: string): { latestCursor: number; minValidCursor: number } {
  const row = db
    .prepare("SELECT latest_cursor, min_valid_cursor FROM user_sync_state WHERE user_id = ?")
    .get(userId) as { latest_cursor: number; min_valid_cursor: number } | undefined;
  if (!row) return { latestCursor: 0, minValidCursor: 0 };
  return { latestCursor: row.latest_cursor, minValidCursor: row.min_valid_cursor };
}
