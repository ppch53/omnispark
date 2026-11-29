import { z } from "zod";
import { PlatformSchema, SYNC_PUSH_LIMITS } from "./common.js";
import {
  ConversationSchema,
  ConversationTypeSchema,
  MessageQuoteSchema,
  MessageRoleSchema,
  MessageSchema,
  MessageStatusSchema,
  SelectionPresetSchema,
  UserPreferencesSchema,
  WebCitationSchema,
  WebSearchModeSchema,
} from "./domain.js";
import { RichDocJsonSchema } from "./rich-text.js";

/* ======================== Sync Pull ======================== */

export const SyncPullModeSchema = z.enum(["delta", "full"]);
export type SyncPullMode = z.infer<typeof SyncPullModeSchema>;

/**
 * GET /api/sync/pull 查询参数（落实 GPT rev 10）：
 * - mode = 'delta'（默认增量拉取）：校验 syncEpoch === server.syncEpoch 且 minValidCursor <= cursor <= serverLatestCursor，
 *   任一不满足即返回 resetRequired: true；
 * - mode = 'full'（全量快照分页拉取，独立于 minValidCursor 拦截）：
 *   第 1 页传 mode=full&cursor=0（不校验 cursor < minValidCursor），服务端锁定 snapshotCursor = serverLatestCursor
 *   并仅分页返回活跃（未删除、未到期）记录（version > cursor AND version <= snapshotCursor）；
 *   第 2..N 页携带同一 syncEpoch 与 snapshotCursor 继续分页（中途若 syncEpoch 轮换则返 resetRequired: true）；
 *   末页（hasMore = false）的 nextCursor 固定等于 snapshotCursor（必然 >= minValidCursor），全量完成后无缝切回 delta 模式。
 */
export const SyncPullQuerySchema = z
  .object({
    mode: SyncPullModeSchema.default("delta"),
    /** 客户端当前持有的服务端同步世代标识；delta 模式与 full 模式第 2..N 页须匹配服务端 syncEpoch */
    syncEpoch: z.string().min(1).max(64).optional(),
    /** 仅 mode='full' 第 2..N 页携带，用于锁定同一快照上界避免并发写入造成翻页漂移 */
    snapshotCursor: z.coerce.number().int().nonnegative().optional(),
    cursor: z.coerce.number().int().nonnegative().default(0),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  })
  .superRefine((q, ctx) => {
    if (q.mode === "delta" && q.snapshotCursor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["snapshotCursor"],
        message: "snapshotCursor is only valid when mode=full",
      });
    }
    if (
      q.mode === "full" &&
      q.snapshotCursor !== undefined &&
      q.cursor > q.snapshotCursor
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["cursor"],
        message: "cursor cannot exceed snapshotCursor in full pull mode",
      });
    }
  });
export type SyncPullQuery = z.infer<typeof SyncPullQuerySchema>;

export const SyncPullResponseSchema = z.object({
  mode: SyncPullModeSchema,
  /** 服务端同步世代 ID：DB 初始化或从 R2 快照恢复上线前强制轮换 */
  syncEpoch: z.string().min(1).max(64),
  /** 仅 mode='full' 返回：本轮全量拉取锁定的服务端上界游标（末页 nextCursor === snapshotCursor） */
  snapshotCursor: z.number().int().nonnegative().nullable().default(null),
  nextCursor: z.number().int().nonnegative(),
  /** 30 天墓碑 GC 推进的最小有效增量游标；仅对 mode='delta' 触发重置，不阻断 mode='full' */
  minValidCursor: z.number().int().nonnegative(),
  resetRequired: z.boolean().default(false),
  /** 服务端权威当前时间戳（用于校正客户端 7 天倒计时显示与 updatedAt 钳制） */
  serverTime: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  conversations: z.array(ConversationSchema),
  messages: z.array(MessageSchema),
  preferences: UserPreferencesSchema.nullable(),
});
export type SyncPullResponse = z.infer<typeof SyncPullResponseSchema>;

/* ======================== Sync Push (Strict Client-Writable Patches) ======================== */

/**
 * 客户端仅可写白名单字段（落实 GPT §7.7 & Claude §8.1-c/e）：
 * - 禁止客户端传入 expiresAt / promotedAt / purgedAt / version；
 * - createType 仅在新建时生效，服务端强制计算 selection TTL 且禁止通过 push 在 selection <-> chat 之间篡改；
 * - 墓碑不可撤销：一旦服务端行 deletedAt/purgedAt 非空，任何旧推送（包括 deletedAt: null）一律拒绝，绝不复活记录。
 */
export const ConversationPatchSchema = z
  .object({
    id: z.string().min(1).max(64),
    /** 客户端上次观察到的服务端 version；新建为 null */
    baseVersion: z.number().int().nonnegative().nullable(),
    /** 仅新建会话时采用；已存在会话修改会被忽略或拒绝 */
    createType: ConversationTypeSchema.optional(),
    title: z.string().max(200).optional(),
    providerId: z.string().nullable().optional(),
    modelId: z.string().nullable().optional(),
    pinned: z.boolean().optional(),
    sourcePlatform: PlatformSchema.nullable().optional(),
    sourceApp: z.string().max(120).nullable().optional(),
    selectionPresetId: z.string().nullable().optional(),
    updatedAt: z.number().int().nonnegative(),
    /** 软删除时间戳；非空表示用户主动删除（删除优先于修改且墓碑不可撤销） */
    deletedAt: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type ConversationPatch = z.infer<typeof ConversationPatchSchema>;

/**
 * 消息客户端可写 Patch：
 * - conversationId 创建后不可修改（修改既有消息的 conversationId 将被服务端以 reason='invalid' 拒绝）；
 * - 附件只能传 attachmentIds（由服务端核验属主与 ready 状态并回填权威 Attachment 元数据，杜绝伪造 r2Key）。
 */
export const MessagePatchSchema = z
  .object({
    id: z.string().min(1).max(64),
    conversationId: z.string().min(1).max(64),
    baseVersion: z.number().int().nonnegative().nullable(),
    role: MessageRoleSchema,
    contentMarkdown: z.string(),
    richDocJson: RichDocJsonSchema.nullable().optional(),
    quote: MessageQuoteSchema.nullable().optional(),
    attachmentIds: z.array(z.string().min(1).max(64)).max(16).default([]),
    reasoning: z.string().nullable().optional(),
    citations: z.array(WebCitationSchema).max(20).optional(),
    modelId: z.string().nullable().optional(),
    status: MessageStatusSchema.default("done"),
    errorMessage: z.string().max(1000).nullable().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    deletedAt: z.number().int().nonnegative().nullable().optional(),
  })
  .strict();
export type MessagePatch = z.infer<typeof MessagePatchSchema>;

export const UserPreferencesPatchSchema = z
  .object({
    baseVersion: z.number().int().nonnegative().nullable(),
    theme: z.enum(["system", "light", "dark"]).optional(),
    defaultChatProviderId: z.string().nullable().optional(),
    defaultChatModelId: z.string().nullable().optional(),
    defaultSelectionProviderId: z.string().nullable().optional(),
    defaultSelectionModelId: z.string().nullable().optional(),
    webSearchMode: WebSearchModeSchema.optional(),
    macSelectionToolbarEnabled: z.boolean().optional(),
    macSelectionAppBlacklist: z.array(z.string().max(128)).max(100).optional(),
    selectionPresets: z.array(SelectionPresetSchema).max(20).optional(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type UserPreferencesPatch = z.infer<typeof UserPreferencesPatchSchema>;

export const SyncPushRequestSchema = z.object({
  /** 必填：客户端当前持有的服务端 syncEpoch；不匹配当前服务端世代时整批返回 409 sync_epoch_mismatch */
  syncEpoch: z.string().min(1).max(64),
  /**
   * 必填：本批次生成时客户端已确认的基准同步游标；
   * 若 lastSyncedCursor < server.minValidCursor（GC 前同世代离线旧批次）或 > serverLatestCursor，
   * 服务端拒绝整批推送并返回 409 sync_cursor_stale（零写入、零推进游标），彻底阻断旧批次复活已 GC 墓碑。
   */
  lastSyncedCursor: z.number().int().nonnegative(),
  /** 作用域 (userId, 'sync:push', idempotencyKey)，服务端保存 24h 请求体哈希；重放时仍服从即时到期规则，严禁回显已过期 current */
  idempotencyKey: z.string().min(8).max(128),
  conversations: z
    .array(ConversationPatchSchema)
    .max(SYNC_PUSH_LIMITS.MAX_CONVERSATIONS)
    .default([]),
  messages: z
    .array(MessagePatchSchema)
    .max(SYNC_PUSH_LIMITS.MAX_MESSAGES)
    .default([]),
  preferences: UserPreferencesPatchSchema.nullable().optional(),
});
export type SyncPushRequest = z.infer<typeof SyncPushRequestSchema>;

export const SyncNonConflictRejectionReasonSchema = z.enum([
  "forbidden",
  "not_found",
  "invalid",
  "expired",
]);
export type SyncNonConflictRejectionReason = z.infer<
  typeof SyncNonConflictRejectionReasonSchema
>;

export const SyncRejectionReasonSchema = z.enum([
  "conflict",
  "forbidden",
  "not_found",
  "invalid",
  "expired",
]);
export type SyncRejectionReason = z.infer<typeof SyncRejectionReasonSchema>;

/**
 * 严格的拒绝项结构（落实 GPT rev 6 Comment 6 & rev 8 Edit 3）：
 * - 越权（forbidden）、不存在（not_found）、非法（invalid）与已过期（expired）严禁携带 current（强制为 null），
 *   彻底杜绝跨账号 probing 泄露他人数据或回显已过期不可读内容；
 * - 仅同属主有效记录的 conflict 冲突才允许返回服务端权威 current 副本供客户端对账（且 24h 幂等重放时若记录已到期/已删须降级为 expired/not_found 且 current: null）。
 */
export const SyncRejectedItemSchema = z.union([
  z
    .object({
      entity: z.literal("conversation"),
      id: z.string(),
      reason: z.literal("conflict"),
      current: ConversationSchema,
    })
    .strict(),
  z
    .object({
      entity: z.literal("message"),
      id: z.string(),
      reason: z.literal("conflict"),
      current: MessageSchema,
    })
    .strict(),
  z
    .object({
      entity: z.literal("preferences"),
      id: z.literal("preferences"),
      reason: z.literal("conflict"),
      current: UserPreferencesSchema,
    })
    .strict(),
  z
    .object({
      entity: z.enum(["conversation", "message", "preferences"]),
      id: z.string(),
      reason: SyncNonConflictRejectionReasonSchema,
      current: z.null(),
    })
    .strict(),
]);
export type SyncRejectedItem = z.infer<typeof SyncRejectedItemSchema>;

export const SyncPushResponseSchema = z.object({
  syncEpoch: z.string().min(1).max(64),
  /** 仅供参考的当前服务端游标回执，客户端不得直接将其作为本地 lastCursor（游标只通过 pull 或 sync:delta 推进） */
  latestCursor: z.number().int().nonnegative(),
  serverTime: z.number().int().nonnegative(),
  acceptedConversationIds: z.array(z.string()),
  acceptedMessageIds: z.array(z.string()),
  acceptedPreferences: z.boolean().default(false),
  rejected: z.array(SyncRejectedItemSchema).default([]),
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;

/** POST /api/selections/:id/promote（空请求体；已是 chat 幂等 200；本人已过期 410；不存在/墓碑/越权 404） */
export const PromoteSelectionResponseSchema = z.object({
  conversation: ConversationSchema,
  /** 仅供回执参考，客户端同步游标仍由 WS sync:delta 或 pull 推进 */
  latestCursor: z.number().int().nonnegative(),
});
export type PromoteSelectionResponse = z.infer<
  typeof PromoteSelectionResponseSchema
>;
