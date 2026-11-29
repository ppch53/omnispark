import { z } from "zod";
import {
  AttachmentKindSchema,
  ConversationSchema,
  MessageSchema,
  ModelOptionSchema,
  PlatformSchema,
  ProviderKindSchema,
  ProviderRouteModeSchema,
  ProviderViewSchema,
  UserPreferencesSchema,
  UserSchema,
  WebCitationSchema,
} from "./domain.js";

/* ======================== 1. Auth & Invite ======================== */

export const OAuthProviderSchema = z.enum(["github", "google"]);
export type OAuthProvider = z.infer<typeof OAuthProviderSchema>;

export const AccessKeyLoginRequestSchema = z.object({
  accessKey: z.string().min(16).max(256),
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type AccessKeyLoginRequest = z.infer<typeof AccessKeyLoginRequestSchema>;

export const AuthTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
  user: UserSchema,
});
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

export const DeviceCodeStartRequestSchema = z.object({
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type DeviceCodeStartRequest = z.infer<typeof DeviceCodeStartRequestSchema>;

export const DeviceCodeStartResponseSchema = z.object({
  deviceCode: z.string().min(16),
  /** 供用户在已登录端输入的 6 位短码 */
  userCode: z.string().regex(/^[A-Z0-9]{6}$/),
  expiresAt: z.number().int().nonnegative(),
  pollIntervalMs: z.number().int().positive(),
});
export type DeviceCodeStartResponse = z.infer<typeof DeviceCodeStartResponseSchema>;

export const DeviceCodePollResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("approved"),
    auth: AuthTokenResponseSchema,
  }),
]);
export type DeviceCodePollResponse = z.infer<typeof DeviceCodePollResponseSchema>;

export const CreateInviteRequestSchema = z.object({
  note: z.string().max(64).default(""),
  maxUses: z.number().int().min(1).max(20).default(1),
  expiresInHours: z.number().int().min(1).max(720).default(72),
});
export type CreateInviteRequest = z.infer<typeof CreateInviteRequestSchema>;

export const CreateMemberAccessKeyRequestSchema = z.object({
  displayName: z.string().min(1).max(64),
  email: z.string().email().nullable().default(null),
});
export type CreateMemberAccessKeyRequest = z.infer<
  typeof CreateMemberAccessKeyRequestSchema
>;

/* ======================== 2. Providers ======================== */

export const UpsertProviderRequestSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1).max(64),
  kind: ProviderKindSchema,
  routeMode: ProviderRouteModeSchema,
  baseUrl: z.string().url().nullable(),
  /** 更新已有渠道时若不修改 Key 可传 null/undefined */
  apiKey: z.string().min(1).nullable().optional(),
  models: z.array(ModelOptionSchema).min(1),
  /** 仅 admin 可设置为 true */
  sharedWithMembers: z.boolean().default(false),
  sharedModelIds: z.array(z.string()).default([]),
});
export type UpsertProviderRequest = z.infer<typeof UpsertProviderRequestSchema>;

export const ListProvidersResponseSchema = z.object({
  providers: z.array(ProviderViewSchema),
});
export type ListProvidersResponse = z.infer<typeof ListProvidersResponseSchema>;

/* ======================== 3. Delta Sync ======================== */

export const SyncPullResponseSchema = z.object({
  nextCursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  conversations: z.array(ConversationSchema),
  messages: z.array(MessageSchema),
  preferences: UserPreferencesSchema.nullable(),
});
export type SyncPullResponse = z.infer<typeof SyncPullResponseSchema>;

export const SyncPushRequestSchema = z.object({
  idempotencyKey: z.string().min(8).max(128),
  conversations: z.array(ConversationSchema).default([]),
  messages: z.array(MessageSchema).default([]),
  preferences: UserPreferencesSchema.nullable().optional(),
});
export type SyncPushRequest = z.infer<typeof SyncPushRequestSchema>;

export const SyncPushResponseSchema = z.object({
  cursor: z.number().int().nonnegative(),
  acceptedConversationIds: z.array(z.string()),
  acceptedMessageIds: z.array(z.string()),
});
export type SyncPushResponse = z.infer<typeof SyncPushResponseSchema>;

export const PromoteSelectionResponseSchema = z.object({
  conversation: ConversationSchema,
  cursor: z.number().int().nonnegative(),
});
export type PromoteSelectionResponse = z.infer<
  typeof PromoteSelectionResponseSchema
>;

/* ======================== 4. LLM Proxy (Normalized SSE) ======================== */

export const ProxyChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
  imageUrls: z.array(z.string().url()).default([]),
});

export const ProxyChatRequestSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  messages: z.array(ProxyChatMessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  enableNativeWebSearch: z.boolean().default(false),
});
export type ProxyChatRequest = z.infer<typeof ProxyChatRequestSchema>;

/** 服务端统一归一化后的 SSE data 事件格式 */
export const NormalizedSseEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({ type: z.literal("reasoning_delta"), text: z.string() }),
  z.object({ type: z.literal("citation"), citation: WebCitationSchema }),
  z.object({
    type: z.literal("usage"),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("done") }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
]);
export type NormalizedSseEvent = z.infer<typeof NormalizedSseEventSchema>;

/* ======================== 5. Single-Step Web Search ======================== */

export const WebSearchRequestSchema = z.object({
  query: z.string().min(1).max(400),
  maxResults: z.number().int().min(1).max(10).default(5),
  fetchTopPages: z.number().int().min(0).max(3).default(2),
});
export type WebSearchRequest = z.infer<typeof WebSearchRequestSchema>;

export const WebSearchResponseSchema = z.object({
  engine: z.enum(["searxng", "tavily", "bocha"]),
  query: z.string(),
  citations: z.array(WebCitationSchema),
  /** 已清洗并编号的参考上下文，前端可直接拼接到本次 Prompt */
  contextMarkdown: z.string(),
});
export type WebSearchResponse = z.infer<typeof WebSearchResponseSchema>;

/* ======================== 6. R2 Attachments & Docs ======================== */

export const AttachmentPresignRequestSchema = z.object({
  kind: AttachmentKindSchema,
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().positive().max(25 * 1024 * 1024),
});
export type AttachmentPresignRequest = z.infer<
  typeof AttachmentPresignRequestSchema
>;

export const AttachmentPresignResponseSchema = z.object({
  attachmentId: z.string().min(1),
  r2Key: z.string().min(1),
  uploadUrl: z.string().url(),
  expiresAt: z.number().int().nonnegative(),
});
export type AttachmentPresignResponse = z.infer<
  typeof AttachmentPresignResponseSchema
>;
