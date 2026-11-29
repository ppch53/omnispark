import {
  SELECTION_TTL_MS,
  type Conversation,
  type Message,
  type UserPreferences,
  SYNC_PUSH_LIMITS,
  SyncPushRequestSchema,
  UserPreferencesSchema,
  type ConversationPatch,
  type MessagePatch,
  type SyncRejectedItem,
  type UserPreferencesPatch,
} from "@omnispark/shared";
import type { AppDeps } from "../deps.js";
import { getMeta, nextVersion } from "../db/migrations.js";
import { immediate } from "../db/database.js";
import { ApiException, invalidRequest } from "../lib/errors.js";
import { sha256Hex } from "../lib/crypto.js";
import { enqueueUnreferencedAttachments } from "../attachments/outbox.js";
import {
  clampClientTime,
  classifyConversation,
  defaultPreferencesDoc,
  getSyncState,
  toConversation,
  toMessages,
  toPreferences,
  type ConversationRow,
  type MessageRow,
  type PreferencesRow,
} from "./serialize.js";
import { broadcastDelta, type ChangedEntities } from "./broadcast.js";

const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
const CONTENT_MAX_CHARS = 262144;

export interface PushResult {
  syncEpoch: string;
  latestCursor: number;
  serverTime: number;
  acceptedConversationIds: string[];
  acceptedMessageIds: string[];
  acceptedPreferences: boolean;
  rejected: SyncRejectedItem[];
}

type Reason = "conflict" | "forbidden" | "not_found" | "invalid" | "expired";
type Entity = "conversation" | "message" | "preferences";

interface StoredRejection {
  entity: Entity;
  id: string;
  reason: Reason;
}

interface StoredResult {
  acceptedConversationIds: string[];
  acceptedMessageIds: string[];
  acceptedPreferences: boolean;
  rejected: StoredRejection[];
}

interface Batch {
  acceptedConversationIds: string[];
  acceptedMessageIds: string[];
  acceptedPreferences: boolean;
  rejected: SyncRejectedItem[];
  storedRejections: StoredRejection[];
  changed: ChangedEntities;
}

function reject(
  batch: Batch,
  entity: Entity,
  id: string,
  reason: Exclude<Reason, "conflict">,
): void {
  batch.rejected.push({ entity, id, reason, current: null } as SyncRejectedItem);
  batch.storedRejections.push({ entity, id, reason });
}

function rejectConflict(batch: Batch, entity: "conversation", id: string, current: Conversation): void;
function rejectConflict(batch: Batch, entity: "message", id: string, current: Message): void;
function rejectConflict(batch: Batch, entity: "preferences", id: string, current: UserPreferences): void;
function rejectConflict(
  batch: Batch,
  entity: Entity,
  id: string,
  current: Conversation | Message | UserPreferences,
): void {
  batch.rejected.push({ entity, id, reason: "conflict", current } as SyncRejectedItem);
  batch.storedRejections.push({ entity, id, reason: "conflict" });
}

function getConversation(deps: AppDeps, id: string): ConversationRow | undefined {
  return deps.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as
    | ConversationRow
    | undefined;
}

function getMessage(deps: AppDeps, id: string): MessageRow | undefined {
  return deps.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
}

export function handleSyncPush(deps: AppDeps, userId: string, rawBody: string): PushResult {
  if (Buffer.byteLength(rawBody, "utf8") > SYNC_PUSH_LIMITS.MAX_BODY_BYTES) {
    throw new ApiException(413, "payload_too_large");
  }
  let json: unknown;
  try {
    json = JSON.parse(rawBody.trim() === "" ? "{}" : rawBody);
  } catch {
    throw new ApiException(400, "invalid_request");
  }
  const parsed = SyncPushRequestSchema.safeParse(json);
  if (!parsed.success) throw invalidRequest(parsed.error);
  const body = parsed.data;
  const requestHash = sha256Hex(rawBody);
  const now = deps.clock.now();
  const epoch = getMeta(deps.db, "sync_epoch")!;

  const outcome = immediate(deps.db, () => {
    const state = getSyncState(deps.db, userId);
    if (body.syncEpoch !== epoch) throw new ApiException(409, "sync_epoch_mismatch");
    if (body.lastSyncedCursor < state.minValidCursor || body.lastSyncedCursor > state.latestCursor) {
      throw new ApiException(409, "sync_cursor_stale");
    }

    deps.db
      .prepare(
        "DELETE FROM idempotency_keys WHERE user_id = ? AND scope = 'sync:push' AND key = ? AND created_at <= ?",
      )
      .run(userId, body.idempotencyKey, now - IDEMPOTENCY_TTL_MS);
    const idem = deps.db
      .prepare(
        "SELECT * FROM idempotency_keys WHERE user_id = ? AND scope = 'sync:push' AND key = ?",
      )
      .get(userId, body.idempotencyKey) as
      | { request_hash: string; result_json: string }
      | undefined;
    if (idem) {
      if (idem.request_hash !== requestHash) {
        throw new ApiException(409, "idempotency_key_reused");
      }
      return { replay: true as const, stored: JSON.parse(idem.result_json) as StoredResult };
    }

    const batch: Batch = {
      acceptedConversationIds: [],
      acceptedMessageIds: [],
      acceptedPreferences: false,
      rejected: [],
      storedRejections: [],
      changed: { conversationIds: [], messageIds: [], preferencesChanged: false },
    };
    const fromCursor = state.latestCursor;

    for (const patch of body.conversations) processConversationPatch(deps, userId, patch, now, batch);
    for (const patch of body.messages) processMessagePatch(deps, userId, patch, now, batch);
    if (body.preferences) processPreferencesPatch(deps, userId, body.preferences, now, batch);

    const storedResult: StoredResult = {
      acceptedConversationIds: batch.acceptedConversationIds,
      acceptedMessageIds: batch.acceptedMessageIds,
      acceptedPreferences: batch.acceptedPreferences,
      rejected: batch.storedRejections,
    };
    deps.db
      .prepare(
        "INSERT INTO idempotency_keys (user_id, scope, key, request_hash, result_json, created_at) VALUES (?, 'sync:push', ?, ?, ?, ?)",
      )
      .run(userId, body.idempotencyKey, requestHash, JSON.stringify(storedResult), now);

    return { replay: false as const, fromCursor, batch };
  });

  const stateAfter = getSyncState(deps.db, userId);

  if (outcome.replay) {
    const stored = outcome.stored;
    return {
      syncEpoch: epoch,
      latestCursor: stateAfter.latestCursor,
      serverTime: now,
      acceptedConversationIds: stored.acceptedConversationIds,
      acceptedMessageIds: stored.acceptedMessageIds,
      acceptedPreferences: stored.acceptedPreferences,
      rejected: stored.rejected.map((r) => rebuildReplayRejection(deps, userId, r, now)),
    };
  }

  const { batch, fromCursor } = outcome;
  const anyVersionAllocated =
    batch.changed.conversationIds.length > 0 ||
    batch.changed.messageIds.length > 0 ||
    batch.changed.preferencesChanged;
  if (anyVersionAllocated) {
    broadcastDelta(deps, userId, fromCursor, batch.changed);
  }
  return {
    syncEpoch: epoch,
    latestCursor: stateAfter.latestCursor,
    serverTime: now,
    acceptedConversationIds: batch.acceptedConversationIds,
    acceptedMessageIds: batch.acceptedMessageIds,
    acceptedPreferences: batch.acceptedPreferences,
    rejected: batch.rejected,
  };
}

function rebuildReplayRejection(deps: AppDeps, userId: string, stored: StoredRejection, now: number): SyncRejectedItem {
  if (stored.reason !== "conflict") {
    return { entity: stored.entity, id: stored.id, reason: stored.reason, current: null } as SyncRejectedItem;
  }
  if (stored.entity === "conversation") {
    const row = getConversation(deps, stored.id);
    const cls = classifyConversation(row, userId, now);
    if (cls === "active") {
      return { entity: "conversation", id: stored.id, reason: "conflict", current: toConversation(row!) };
    }
    const downgraded: Reason = cls === "tombstone_purged" || cls === "expired" ? "expired" : "not_found";
    return { entity: "conversation", id: stored.id, reason: downgraded, current: null } as SyncRejectedItem;
  }
  if (stored.entity === "message") {
    const row = getMessage(deps, stored.id);
    if (!row || row.user_id !== userId || row.deleted_at != null) {
      return { entity: "message", id: stored.id, reason: "not_found", current: null } as SyncRejectedItem;
    }
    const conv = getConversation(deps, row.conversation_id);
    const cls = classifyConversation(conv, userId, now);
    if (cls === "tombstone_purged" || cls === "expired") {
      return { entity: "message", id: stored.id, reason: "expired", current: null } as SyncRejectedItem;
    }
    if (cls !== "active") {
      return { entity: "message", id: stored.id, reason: "not_found", current: null } as SyncRejectedItem;
    }
    const [serialized] = toMessages(deps.db, [row]);
    return { entity: "message", id: stored.id, reason: "conflict", current: serialized! };
  }
  const prefs = deps.db.prepare("SELECT * FROM user_preferences WHERE user_id = ?").get(userId) as
    | PreferencesRow
    | undefined;
  if (!prefs) {
    return { entity: "preferences", id: "preferences", reason: "not_found", current: null } as SyncRejectedItem;
  }
  return { entity: "preferences", id: "preferences", reason: "conflict", current: toPreferences(prefs) };
}

/* ---------------- conversations ---------------- */

function processConversationPatch(deps: AppDeps, userId: string, patch: ConversationPatch, now: number, batch: Batch): void {
  const existing = getConversation(deps, patch.id);
  const cls = classifyConversation(existing, userId, now);

  if (patch.baseVersion === null) {
    if (cls === "foreign") return void reject(batch, "conversation", patch.id, "forbidden");
    if (cls === "tombstone_purged" || cls === "expired") return void reject(batch, "conversation", patch.id, "expired");
    if (cls === "tombstone") return void reject(batch, "conversation", patch.id, "not_found");
    if (cls === "active") {
      rejectConflict(batch, "conversation", patch.id, toConversation(existing!));
      return;
    }
    if (patch.deletedAt != null) return void reject(batch, "conversation", patch.id, "invalid");
    const type = patch.createType ?? "chat";
    const expiresAt = type === "selection" ? now + SELECTION_TTL_MS : null;
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare(
        `INSERT INTO conversations (id, user_id, type, title, provider_id, model_id, pinned, expires_at, promoted_at,
           source_platform, source_app, selection_preset_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        patch.id,
        userId,
        type,
        patch.title ?? "",
        patch.providerId !== undefined ? patch.providerId : null,
        patch.modelId !== undefined ? patch.modelId : null,
        patch.pinned === true ? 1 : 0,
        expiresAt,
        patch.sourcePlatform !== undefined ? patch.sourcePlatform : null,
        patch.sourceApp !== undefined ? patch.sourceApp : null,
        patch.selectionPresetId !== undefined ? patch.selectionPresetId : null,
        version,
        now,
        clampClientTime(patch.updatedAt, now),
      );
    batch.acceptedConversationIds.push(patch.id);
    batch.changed.conversationIds.push(patch.id);
    return;
  }

  if (cls === "absent") return void reject(batch, "conversation", patch.id, "not_found");
  if (cls === "foreign") return void reject(batch, "conversation", patch.id, "forbidden");
  if (cls === "tombstone_purged" || cls === "expired") return void reject(batch, "conversation", patch.id, "expired");
  if (cls === "tombstone") return void reject(batch, "conversation", patch.id, "not_found");
  const row = existing!;
  if (patch.createType !== undefined && patch.createType !== row.type) {
    return void reject(batch, "conversation", patch.id, "invalid");
  }
  const clamped = clampClientTime(patch.updatedAt, now);

  if (patch.deletedAt != null) {
    deleteConversationTree(deps, userId, row, now);
    batch.acceptedConversationIds.push(patch.id);
    batch.changed.conversationIds.push(patch.id);
    return;
  }

  if (patch.baseVersion === row.version || clamped > row.updated_at) {
    const version = nextVersion(deps.db, userId);
    const sets: string[] = ["version = ?", "updated_at = ?"];
    const args: unknown[] = [version, Math.max(row.updated_at, clamped)];
    const mutable: [string, keyof ConversationPatch][] = [
      ["title", "title"],
      ["provider_id", "providerId"],
      ["model_id", "modelId"],
      ["source_platform", "sourcePlatform"],
      ["source_app", "sourceApp"],
      ["selection_preset_id", "selectionPresetId"],
    ];
    for (const [col, key] of mutable) {
      if (patch[key] !== undefined) {
        sets.push(`${col} = ?`);
        args.push(patch[key]);
      }
    }
    if (patch.pinned !== undefined) {
      sets.push("pinned = ?");
      args.push(patch.pinned ? 1 : 0);
    }
    args.push(patch.id);
    deps.db.prepare(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    batch.acceptedConversationIds.push(patch.id);
    batch.changed.conversationIds.push(patch.id);
    return;
  }
  rejectConflict(batch, "conversation", patch.id, toConversation(row));
}

/** Physically delete a conversation's messages + attachment links, then tombstone it. */
export function deleteConversationTree(deps: AppDeps, userId: string, row: ConversationRow, now: number): void {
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
  const version = nextVersion(deps.db, userId);
  deps.db
    .prepare("UPDATE conversations SET title = '', source_app = NULL, deleted_at = ?, version = ? WHERE id = ?")
    .run(now, version, row.id);
}

/* ---------------- messages ---------------- */

function validateAttachments(deps: AppDeps, userId: string, ids: string[]): boolean {
  for (const id of ids) {
    const row = deps.db.prepare("SELECT user_id, status FROM attachments WHERE id = ?").get(id) as
      | { user_id: string; status: string }
      | undefined;
    if (!row || row.user_id !== userId || row.status !== "ready") return false;
  }
  return true;
}

function insertMessageAttachments(deps: AppDeps, messageId: string, ids: string[]): void {
  const stmt = deps.db.prepare(
    "INSERT INTO message_attachments (message_id, attachment_id, position) VALUES (?, ?, ?)",
  );
  ids.forEach((id, position) => stmt.run(messageId, id, position));
}

function processMessagePatch(deps: AppDeps, userId: string, patch: MessagePatch, now: number, batch: Batch): void {
  const conv = getConversation(deps, patch.conversationId);
  const convCls = classifyConversation(conv, userId, now);
  if (convCls === "absent") return void reject(batch, "message", patch.id, "not_found");
  if (convCls === "foreign") return void reject(batch, "message", patch.id, "forbidden");
  if (convCls === "tombstone_purged" || convCls === "expired") return void reject(batch, "message", patch.id, "expired");
  if (convCls === "tombstone") return void reject(batch, "message", patch.id, "not_found");

  const existing = getMessage(deps, patch.id);

  if (patch.baseVersion === null) {
    if (existing) {
      if (existing.user_id !== userId) return void reject(batch, "message", patch.id, "forbidden");
      if (existing.deleted_at != null) return void reject(batch, "message", patch.id, "not_found");
      const [current] = toMessages(deps.db, [existing]);
      rejectConflict(batch, "message", patch.id, current!);
      return;
    }
    if (patch.deletedAt != null) return void reject(batch, "message", patch.id, "invalid");
    if (!validateAttachments(deps, userId, patch.attachmentIds)) {
      return void reject(batch, "message", patch.id, "invalid");
    }
    if (
      patch.contentMarkdown.length > CONTENT_MAX_CHARS ||
      (patch.reasoning != null && patch.reasoning.length > CONTENT_MAX_CHARS)
    ) {
      return void reject(batch, "message", patch.id, "invalid");
    }
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare(
        `INSERT INTO messages (id, user_id, conversation_id, role, content_markdown, rich_doc_json, quote_json,
           reasoning, citations_json, model_id, status, error_message, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        patch.id,
        userId,
        patch.conversationId,
        patch.role,
        patch.contentMarkdown,
        patch.richDocJson != null ? JSON.stringify(patch.richDocJson) : null,
        patch.quote != null ? JSON.stringify(patch.quote) : null,
        patch.reasoning ?? null,
        JSON.stringify(patch.citations ?? []),
        patch.modelId !== undefined ? patch.modelId : null,
        patch.status,
        patch.errorMessage !== undefined ? patch.errorMessage : null,
        version,
        clampClientTime(patch.createdAt, now),
        clampClientTime(patch.updatedAt, now),
      );
    insertMessageAttachments(deps, patch.id, patch.attachmentIds);
    batch.acceptedMessageIds.push(patch.id);
    batch.changed.messageIds.push(patch.id);
    return;
  }

  // UPDATE-ONLY
  if (!existing) return void reject(batch, "message", patch.id, "not_found");
  if (existing.user_id !== userId) return void reject(batch, "message", patch.id, "forbidden");
  if (existing.deleted_at != null) return void reject(batch, "message", patch.id, "not_found");
  if (patch.conversationId !== existing.conversation_id) return void reject(batch, "message", patch.id, "invalid");
  if (patch.role !== existing.role) return void reject(batch, "message", patch.id, "invalid");

  if (patch.deletedAt != null) {
    const attachmentIds = (
      deps.db.prepare("SELECT attachment_id AS id FROM message_attachments WHERE message_id = ?").all(patch.id) as {
        id: string;
      }[]
    ).map((a) => a.id);
    deps.db.prepare("DELETE FROM message_attachments WHERE message_id = ?").run(patch.id);
    enqueueUnreferencedAttachments(deps.db, attachmentIds, now);
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare(
        `UPDATE messages SET content_markdown = '', rich_doc_json = NULL, quote_json = NULL, reasoning = NULL,
           citations_json = '[]', error_message = NULL, deleted_at = ?, version = ? WHERE id = ?`,
      )
      .run(now, version, patch.id);
    batch.acceptedMessageIds.push(patch.id);
    batch.changed.messageIds.push(patch.id);
    return;
  }

  if (patch.baseVersion === existing.version) {
    if (!validateAttachments(deps, userId, patch.attachmentIds)) {
      return void reject(batch, "message", patch.id, "invalid");
    }
    if (
      patch.contentMarkdown.length > CONTENT_MAX_CHARS ||
      (patch.reasoning != null && patch.reasoning.length > CONTENT_MAX_CHARS)
    ) {
      return void reject(batch, "message", patch.id, "invalid");
    }
    const version = nextVersion(deps.db, userId);
    // contentMarkdown/status/attachmentIds are full-state; optional fields are
    // only overwritten when present in the patch (explicit null still clears)
    const sets: string[] = ["content_markdown = ?", "status = ?", "version = ?", "updated_at = ?"];
    const args: unknown[] = [
      patch.contentMarkdown,
      patch.status,
      version,
      clampClientTime(patch.updatedAt, now),
    ];
    if (patch.richDocJson !== undefined) {
      sets.push("rich_doc_json = ?");
      args.push(patch.richDocJson != null ? JSON.stringify(patch.richDocJson) : null);
    }
    if (patch.quote !== undefined) {
      sets.push("quote_json = ?");
      args.push(patch.quote != null ? JSON.stringify(patch.quote) : null);
    }
    if (patch.reasoning !== undefined) {
      sets.push("reasoning = ?");
      args.push(patch.reasoning);
    }
    if (patch.citations !== undefined) {
      sets.push("citations_json = ?");
      args.push(JSON.stringify(patch.citations));
    }
    if (patch.modelId !== undefined) {
      sets.push("model_id = ?");
      args.push(patch.modelId);
    }
    if (patch.errorMessage !== undefined) {
      sets.push("error_message = ?");
      args.push(patch.errorMessage);
    }
    args.push(patch.id);
    deps.db.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    deps.db.prepare("DELETE FROM message_attachments WHERE message_id = ?").run(patch.id);
    insertMessageAttachments(deps, patch.id, patch.attachmentIds);
    batch.acceptedMessageIds.push(patch.id);
    batch.changed.messageIds.push(patch.id);
    return;
  }
  const [current] = toMessages(deps.db, [existing]);
  rejectConflict(batch, "message", patch.id, current!);
}

/* ---------------- preferences ---------------- */

const PREFS_PATCH_KEYS = [
  "theme",
  "defaultChatProviderId",
  "defaultChatModelId",
  "defaultSelectionProviderId",
  "defaultSelectionModelId",
  "webSearchMode",
  "macSelectionToolbarEnabled",
  "macSelectionAppBlacklist",
  "selectionPresets",
] as const;

function processPreferencesPatch(deps: AppDeps, userId: string, patch: UserPreferencesPatch, now: number, batch: Batch): void {
  const row = deps.db.prepare("SELECT * FROM user_preferences WHERE user_id = ?").get(userId) as
    | PreferencesRow
    | undefined;
  const patchFields: Record<string, unknown> = {};
  for (const key of PREFS_PATCH_KEYS) {
    if (patch[key] !== undefined) patchFields[key] = patch[key];
  }

  if (!row) {
    if (patch.baseVersion !== null) {
      reject(batch, "preferences", "preferences", "not_found");
      batch.acceptedPreferences = batch.acceptedPreferences || false;
      return;
    }
    const doc = { ...defaultPreferencesDoc(), ...patchFields };
    UserPreferencesSchema.parse({ ...doc, version: 1, updatedAt: clampClientTime(patch.updatedAt, now) });
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare("INSERT INTO user_preferences (user_id, doc_json, version, updated_at) VALUES (?, ?, ?, ?)")
      .run(userId, JSON.stringify(doc), version, clampClientTime(patch.updatedAt, now));
    batch.acceptedPreferences = true;
    batch.changed.preferencesChanged = true;
    return;
  }

  const clamped = clampClientTime(patch.updatedAt, now);
  if (patch.baseVersion === row.version || clamped > row.updated_at) {
    const storedDoc = JSON.parse(row.doc_json) as Record<string, unknown>;
    const doc = { ...storedDoc, ...patchFields };
    UserPreferencesSchema.parse({ ...doc, version: row.version + 1, updatedAt: Math.max(row.updated_at, clamped) });
    const version = nextVersion(deps.db, userId);
    deps.db
      .prepare("UPDATE user_preferences SET doc_json = ?, version = ?, updated_at = ? WHERE user_id = ?")
      .run(JSON.stringify(doc), version, Math.max(row.updated_at, clamped), userId);
    batch.acceptedPreferences = true;
    batch.changed.preferencesChanged = true;
    return;
  }
  rejectConflict(batch, "preferences", "preferences", toPreferences(row));
}
