import { z } from "zod";
import { PlatformSchema, SafeHttpUrlSchema } from "./common.js";
import { RichDocJsonSchema } from "./rich-text.js";

export const UserRoleSchema = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserSchema = z.object({
  id: z.string().min(1),
  email: z.string().email().nullable(),
  displayName: z.string().min(1).max(64),
  avatarUrl: SafeHttpUrlSchema.nullable(),
  role: UserRoleSchema,
  disabled: z.boolean().default(false),
  createdAt: z.number().int().nonnegative(),
});
export type User = z.infer<typeof UserSchema>;

export const ProviderKindSchema = z.enum([
  "openai_compatible",
  "gemini",
  "anthropic",
  "openrouter",
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ProviderRouteModeSchema = z.enum(["direct", "vps_proxy"]);
export type ProviderRouteMode = z.infer<typeof ProviderRouteModeSchema>;

export const ModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  supportsVision: z.boolean().default(false),
  supportsNativeWebSearch: z.boolean().default(false),
  supportsReasoning: z.boolean().default(false),
  defaultMaxOutputTokens: z.number().int().positive().max(262_144).optional(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

/**
 * 严格的渠道响应辨别联合类型（落实 GPT §7.3）：
 * - OwnProviderView (isShared: false): 用户自建渠道视图
 * - SharedProviderView (isShared: true): 管理员共享给 member 的只读虚拟视图，
 *   物理结构上不包含 baseUrl / hasApiKey / apiKeyHint / sharedWithMembers / sharedModelIds，
 *   且 routeMode 强制固定为 'vps_proxy'，models 仅包含管理员授权的子集。
 */
export const OwnProviderViewSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(64),
    kind: ProviderKindSchema,
    isShared: z.literal(false),
    routeMode: ProviderRouteModeSchema,
    /** null 表示使用官方默认上游地址 */
    baseUrl: SafeHttpUrlSchema.nullable(),
    /** direct 模式下服务端不托管 Key，hasApiKey 为 false；vps_proxy 模式下表示服务端是否已加密保存 Key */
    hasApiKey: z.boolean(),
    apiKeyHint: z.string().max(16).nullable(),
    models: z.array(ModelOptionSchema).min(1),
    /** 仅 admin 可开启共享及指定授权模型列表 */
    sharedWithMembers: z.boolean().default(false),
    sharedModelIds: z.array(z.string()).default([]),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type OwnProviderView = z.infer<typeof OwnProviderViewSchema>;

export const SharedProviderViewSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(64),
    kind: ProviderKindSchema,
    isShared: z.literal(true),
    routeMode: z.literal("vps_proxy"),
    /** 仅包含管理员已授权给子号的模型列表 */
    models: z.array(ModelOptionSchema).min(1),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type SharedProviderView = z.infer<typeof SharedProviderViewSchema>;

export const ProviderViewSchema = z.discriminatedUnion("isShared", [
  OwnProviderViewSchema,
  SharedProviderViewSchema,
]);
export type ProviderView = z.infer<typeof ProviderViewSchema>;

export const SelectionPresetSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(24),
  icon: z.string().max(8),
  systemPrompt: z.string().min(1).max(2000),
  /** 可选覆盖默认划词极速模型 */
  providerId: z.string().nullable().default(null),
  modelId: z.string().nullable().default(null),
  order: z.number().int().nonnegative(),
});
export type SelectionPreset = z.infer<typeof SelectionPresetSchema>;

export const DEFAULT_SELECTION_PRESETS: SelectionPreset[] = [
  {
    id: "translate",
    label: "翻译",
    icon: "🌐",
    systemPrompt:
      "你是精准自然的双语翻译助手。中文内容译为地道英文，非中文内容译为流畅简体中文；若是专业术语请补充简短释义。",
    providerId: null,
    modelId: null,
    order: 0,
  },
  {
    id: "explain",
    label: "解释",
    icon: "💡",
    systemPrompt:
      "用通俗易懂的简体中文深入浅出地解释用户选中的文本或术语，必要时举一个简短贴切的例子。",
    providerId: null,
    modelId: null,
    order: 1,
  },
  {
    id: "summary",
    label: "总结",
    icon: "📝",
    systemPrompt:
      "用简洁的 3~5 条要点提炼用户选中内容的核心观点，保留关键数据与结论。",
    providerId: null,
    modelId: null,
    order: 2,
  },
  {
    id: "ask",
    label: "提问",
    icon: "💬",
    systemPrompt:
      "结合用户选中的原文上下文，准确、简洁地回答用户随后的追问。",
    providerId: null,
    modelId: null,
    order: 3,
  },
];

export const WebSearchModeSchema = z.enum([
  "auto",
  "native",
  "searxng",
  "external",
]);
export type WebSearchMode = z.infer<typeof WebSearchModeSchema>;

export const UserPreferencesSchema = z.object({
  theme: z.enum(["system", "light", "dark"]).default("system"),
  defaultChatProviderId: z.string().nullable().default(null),
  defaultChatModelId: z.string().nullable().default(null),
  defaultSelectionProviderId: z.string().nullable().default(null),
  defaultSelectionModelId: z.string().nullable().default(null),
  webSearchMode: WebSearchModeSchema.default("auto"),
  macSelectionToolbarEnabled: z.boolean().default(true),
  macSelectionAppBlacklist: z
    .array(z.string())
    .default([
      "com.apple.Terminal",
      "com.googlecode.iterm2",
      "com.1password.1password",
      "com.apple.keychainaccess",
    ]),
  selectionPresets: z.array(SelectionPresetSchema).default(DEFAULT_SELECTION_PRESETS),
  /** 服务端单调递增同步版本号（只读） */
  version: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

export const ConversationTypeSchema = z.enum(["chat", "selection"]);
export type ConversationType = z.infer<typeof ConversationTypeSchema>;

export const ConversationSchema = z.object({
  id: z.string().min(1).max(64),
  type: ConversationTypeSchema,
  title: z.string().max(200),
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  pinned: z.boolean().default(false),
  /** 服务端根据服务端时钟赋值；仅 type === 'selection' 时非空，转正后置 null */
  expiresAt: z.number().int().nonnegative().nullable(),
  promotedAt: z.number().int().nonnegative().nullable().default(null),
  sourcePlatform: PlatformSchema.nullable().default(null),
  sourceApp: z.string().max(120).nullable().default(null),
  selectionPresetId: z.string().nullable().default(null),
  /** 服务端单调递增同步版本号（只读，每行唯一递增） */
  version: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  deletedAt: z.number().int().nonnegative().nullable().default(null),
  /** 非空表示该墓碑由 7 天 TTL 到期自动清理产生（用于 UI 区分手动删除与到期清理） */
  purgedAt: z.number().int().nonnegative().nullable().default(null),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const AttachmentKindSchema = z.enum(["image", "document"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentStatusSchema = z.enum(["pending", "ready", "deleted"]);
export type AttachmentStatus = z.infer<typeof AttachmentStatusSchema>;

export const AttachmentSchema = z.object({
  id: z.string().min(1).max(64),
  kind: AttachmentKindSchema,
  status: AttachmentStatusSchema,
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  /** R2 对象标识由服务端权威管理，前端读取文件走 GET /api/attachments/:id/url */
  r2Key: z.string().nullable(),
  /** 文档类附件（PDF/DOCX/TXT/MD）提取的纯文本，用于轻量上下文注入 */
  extractedText: z.string().max(120_000).nullable().default(null),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const WebCitationSchema = z.object({
  index: z.number().int().positive(),
  title: z.string().min(1).max(500),
  url: SafeHttpUrlSchema,
  domain: z.string().min(1).max(255),
  snippet: z.string().max(2000),
  fetchedExcerpt: z.string().max(4000).nullable().default(null),
});
export type WebCitation = z.infer<typeof WebCitationSchema>;

export const MessageQuoteSchema = z.object({
  sourceMessageId: z.string().nullable().default(null),
  snippet: z.string().min(1).max(4000),
});
export type MessageQuote = z.infer<typeof MessageQuoteSchema>;

export const MessageRoleSchema = z.enum(["user", "assistant", "system"]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const MessageStatusSchema = z.enum(["streaming", "done", "error"]);
export type MessageStatus = z.infer<typeof MessageStatusSchema>;

export const MessageSchema = z.object({
  id: z.string().min(1).max(64),
  conversationId: z.string().min(1).max(64),
  role: MessageRoleSchema,
  /** 发给大模型的标准 Markdown 内容 */
  contentMarkdown: z.string(),
  /** 经过严格白名单校验的 Tiptap WYSIWYG 富文本 JSON AST */
  richDocJson: RichDocJsonSchema.nullable().default(null),
  /** 回复内划词触发的局部引用追问片段 */
  quote: MessageQuoteSchema.nullable().default(null),
  attachments: z.array(AttachmentSchema).default([]),
  /** 思考型模型的折叠思维过程 */
  reasoning: z.string().nullable().default(null),
  /** 单步联网搜索返回的来源引用 */
  citations: z.array(WebCitationSchema).default([]),
  modelId: z.string().nullable().default(null),
  status: MessageStatusSchema.default("done"),
  errorMessage: z.string().nullable().default(null),
  /** 服务端单调递增同步版本号（只读） */
  version: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  deletedAt: z.number().int().nonnegative().nullable().default(null),
});
export type Message = z.infer<typeof MessageSchema>;
