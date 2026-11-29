import { z } from "zod";
import { SafeHttpUrlSchema } from "./common.js";
import {
  AttachmentKindSchema,
  AttachmentSchema,
  ModelOptionSchema,
  ProviderKindSchema,
  ProviderRouteModeSchema,
  ProviderViewSchema,
  WebCitationSchema,
} from "./domain.js";

/* ======================== 1. Providers ======================== */

/**
 * 渠道创建/更新请求：
 * - direct 模式强制禁止向服务端上传 apiKey（自有直连 Key 仅留在拥有者本机 Keychain/Keystore）
 * - vps_proxy 模式服务端 AES-256-GCM 加密保管 Key
 */
export const UpsertProviderRequestSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(64),
    kind: ProviderKindSchema,
    routeMode: ProviderRouteModeSchema,
    baseUrl: SafeHttpUrlSchema.nullable(),
    /** 仅 vps_proxy 模式可传；更新时若不修改 Key 传 null/undefined */
    apiKey: z.string().min(1).max(512).nullable().optional(),
    models: z.array(ModelOptionSchema).min(1).max(200),
    /** 仅 admin 可设置为 true，且必须配合 vps_proxy 模式 */
    sharedWithMembers: z.boolean().default(false),
    sharedModelIds: z.array(z.string().min(1)).default([]),
  })
  .superRefine((data, ctx) => {
    if (data.routeMode === "direct") {
      if (data.apiKey) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["apiKey"],
          message:
            "Direct-mode API keys must stay on-device and cannot be uploaded to server",
        });
      }
      if (data.sharedWithMembers) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sharedWithMembers"],
          message: "Shared providers must use vps_proxy routeMode",
        });
      }
    }
    if (data.sharedWithMembers && data.sharedModelIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sharedModelIds"],
        message:
          "At least one model must be explicitly authorized when sharedWithMembers is true",
      });
    }
  });
export type UpsertProviderRequest = z.infer<typeof UpsertProviderRequestSchema>;

export const ListProvidersResponseSchema = z.object({
  providers: z.array(ProviderViewSchema),
});
export type ListProvidersResponse = z.infer<typeof ListProvidersResponseSchema>;

/**
 * POST /api/providers/:id/test（仅渠道拥有者可调用，member 对共享渠道调用一律返回 403）：
 * errorCode 仅限归一化安全枚举，message 必须经脱敏映射，严禁透传上游原始响应体、私钥前缀或私有 URL。
 */
export const TestProviderResponseSchema = z
  .object({
    ok: z.boolean(),
    latencyMs: z.number().int().nonnegative(),
    errorCode: z
      .enum([
        "upstream_auth",
        "upstream_rate_limited",
        "upstream_unavailable",
        "upstream_bad_request",
        "ssrf_blocked",
        "timeout",
        "internal",
      ])
      .nullable()
      .default(null),
    message: z.string().max(256).nullable().default(null),
  })
  .strict();
export type TestProviderResponse = z.infer<typeof TestProviderResponseSchema>;

/* ======================== 2. LLM Proxy (Normalized SSE) ======================== */

export const ReasoningEffortSchema = z.enum(["low", "medium", "high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const ProxyChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
  /** 仅允许传同属主已验证 ready 的图片附件 ID（杜绝任意外部 imageUrls 引发 SSRF） */
  attachmentIds: z.array(z.string().min(1).max(64)).max(10).default([]),
});
export type ProxyChatMessage = z.infer<typeof ProxyChatMessageSchema>;

export const ProxyChatRequestSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  messages: z.array(ProxyChatMessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  /** Anthropic 等上游必填，不传时服务端按模型默认补全（如 8192） */
  maxOutputTokens: z.number().int().positive().max(262_144).optional(),
  reasoning: z
    .object({
      effort: ReasoningEffortSchema,
    })
    .nullable()
    .optional(),
  enableNativeWebSearch: z.boolean().default(false),
  /** 可选关联元数据，用于日志追踪与 member 用量计量 */
  conversationId: z.string().min(1).max(64).optional(),
  assistantMessageId: z.string().min(1).max(64).optional(),
});
export type ProxyChatRequest = z.infer<typeof ProxyChatRequestSchema>;

export const SseFinishReasonSchema = z.enum([
  "stop",
  "length",
  "content_filter",
  "aborted",
  "other",
]);
export type SseFinishReason = z.infer<typeof SseFinishReasonSchema>;

export const NormalizedSseErrorCodeSchema = z.enum([
  "upstream_auth",
  "upstream_rate_limited",
  "upstream_unavailable",
  "upstream_bad_request",
  "context_length_exceeded",
  "content_filtered",
  "model_not_allowed",
  "quota_exceeded",
  "stream_budget_exceeded",
  "timeout",
  "aborted",
  "internal",
]);
export type NormalizedSseErrorCode = z.infer<
  typeof NormalizedSseErrorCodeSchema
>;

/**
 * 服务端代理与前端直连适配器共用的统一归一化 SSE 事件流：
 * - 首帧固定为 start
 * - usage 至多出现一次，紧邻 done 之前（部分中转站可能缺失）
 * - 每个流以且仅以一个终止事件结束：done 或 error（message 必须脱敏，不得泄露上游 Key 或私有 URL）
 */
export const NormalizedSseEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start"),
    requestId: z.string().min(1),
    modelId: z.string().min(1),
  }),
  z.object({ type: z.literal("delta"), text: z.string() }),
  z.object({ type: z.literal("reasoning_delta"), text: z.string() }),
  z.object({ type: z.literal("citation"), citation: WebCitationSchema }),
  z.object({
    type: z.literal("usage"),
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    cachedPromptTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("done"),
    finishReason: SseFinishReasonSchema,
  }),
  z.object({
    type: z.literal("error"),
    code: NormalizedSseErrorCodeSchema,
    message: z.string().min(1).max(256),
    retryable: z.boolean(),
  }),
]);
export type NormalizedSseEvent = z.infer<typeof NormalizedSseEventSchema>;

/* ======================== 3. Single-Step Web Search ======================== */

export const WebSearchTimeRangeSchema = z.enum([
  "day",
  "week",
  "month",
  "year",
]);
export type WebSearchTimeRange = z.infer<typeof WebSearchTimeRangeSchema>;

export const WebSearchRequestSchema = z.object({
  query: z.string().min(1).max(400),
  maxResults: z.number().int().min(1).max(10).default(5),
  fetchTopPages: z.number().int().min(0).max(3).default(2),
  language: z.string().max(16).default("auto"),
  timeRange: WebSearchTimeRangeSchema.nullable().default(null),
  mode: z.enum(["auto", "searxng", "external"]).default("auto"),
});
export type WebSearchRequest = z.infer<typeof WebSearchRequestSchema>;

export const WebSearchResponseSchema = z.object({
  engine: z.enum(["searxng", "tavily", "bocha"]),
  fallbackFrom: z.enum(["searxng", "tavily", "bocha"]).nullable().default(null),
  unresponsiveEngines: z.array(z.string()).default([]),
  tookMs: z.number().int().nonnegative(),
  query: z.string(),
  citations: z.array(WebCitationSchema),
  /** 已清洗编号且带不可信网页边界声明的参考上下文 */
  contextMarkdown: z.string(),
});
export type WebSearchResponse = z.infer<typeof WebSearchResponseSchema>;

/* ======================== 4. R2 Attachments Lifecycle ======================== */

export const ALLOWED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export const ALLOWED_DOCUMENT_MIMES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
  "text/markdown",
] as const;

const IMAGE_MIME_SET = new Set<string>(ALLOWED_IMAGE_MIMES);
const DOCUMENT_MIME_SET = new Set<string>(ALLOWED_DOCUMENT_MIMES);

/**
 * POST /api/attachments/presign（落实 GPT rev 6 Comment 5）：
 * - 按 kind 严格校验 MIME 白名单，拒绝跨类或未授权类型（如 image/svg+xml、text/html）；
 * - 服务端仅签发指向临时暂存路径 `users/{userId}/uploads/{attachmentId}` 的短效 PUT URL；
 * - 真正完成时由 POST /api/attachments/:id/complete 读取暂存字节核验魔数/长度/SHA-256，
 *   再服务端拷贝至不可变最终对象 `users/{userId}/attachments/{attachmentId}` 并删除暂存对象，
 *   从根源杜绝预签名 PUT 在过期前重用覆盖已验证对象（TOCTOU）。
 */
export const AttachmentPresignRequestSchema = z
  .object({
    kind: AttachmentKindSchema,
    filename: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(128),
    sizeBytes: z.number().int().positive().max(15 * 1024 * 1024),
    /** 可选 SHA-256 hex 校验和，完成校验时强制核对 */
    sha256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.kind === "image" && !IMAGE_MIME_SET.has(data.mimeType)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mimeType"],
        message: `Unsupported image MIME type: ${data.mimeType}`,
      });
    }
    if (data.kind === "document" && !DOCUMENT_MIME_SET.has(data.mimeType)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mimeType"],
        message: `Unsupported document MIME type: ${data.mimeType}`,
      });
    }
  });
export type AttachmentPresignRequest = z.infer<
  typeof AttachmentPresignRequestSchema
>;

export const AttachmentPresignResponseSchema = z.object({
  attachmentId: z.string().min(1),
  /** 指向暂存上传对象的 key（users/{userId}/uploads/{attachmentId}）；complete 后迁移至不可变 attachments/ 路径 */
  stagingKey: z.string().min(1),
  uploadUrl: SafeHttpUrlSchema,
  requiredHeaders: z.record(z.string(), z.string()).default({}),
  expiresAt: z.number().int().nonnegative(),
});
export type AttachmentPresignResponse = z.infer<
  typeof AttachmentPresignResponseSchema
>;

/** POST /api/attachments/:id/complete：原子锁定 pending -> verifying -> ready，读取实际内容核验魔数并冻结为不可变对象 */
export const AttachmentCompleteRequestSchema = z.object({
  sha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
});
export type AttachmentCompleteRequest = z.infer<
  typeof AttachmentCompleteRequestSchema
>;

export const AttachmentCompleteResponseSchema = z.object({
  attachment: AttachmentSchema,
});
export type AttachmentCompleteResponse = z.infer<
  typeof AttachmentCompleteResponseSchema
>;

/** GET /api/attachments/:id/url：短时效只读下载 URL（不越过关联划词的 expiresAt） */
export const AttachmentReadUrlResponseSchema = z.object({
  url: SafeHttpUrlSchema,
  expiresAt: z.number().int().nonnegative(),
});
export type AttachmentReadUrlResponse = z.infer<
  typeof AttachmentReadUrlResponseSchema
>;
