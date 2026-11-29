import { z } from "zod";

/** 划词临时记录保留时长：7 天（毫秒） */
export const SELECTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const PlatformSchema = z.enum(["macos", "android", "ios", "web"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const UserRoleSchema = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserSchema = z.object({
  id: z.string().min(1),
  email: z.string().email().nullable(),
  displayName: z.string().min(1).max(64),
  avatarUrl: z.string().url().nullable(),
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
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

/**
 * 面向客户端返回的渠道视图：
 * - 对于用户自建渠道：返回 hasApiKey 与 apiKeyHint（仅末4位），绝不返回完整明文 Key（直连模式本地缓存除外）
 * - 对于管理员共享给子号的虚拟渠道（isShared = true）：绝不暴露 baseUrl 与任何 Key 信息，强制走 vps_proxy
 */
export const ProviderViewSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(64),
  kind: ProviderKindSchema,
  isShared: z.boolean(),
  routeMode: ProviderRouteModeSchema,
  baseUrl: z.string().url().nullable(),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().max(16).nullable(),
  models: z.array(ModelOptionSchema),
  /** 仅管理员自己的渠道可配置是否共享给子号及允许的模型列表 */
  sharedWithMembers: z.boolean().default(false),
  sharedModelIds: z.array(z.string()).default([]),
  updatedAt: z.number().int().nonnegative(),
});
export type ProviderView = z.infer<typeof ProviderViewSchema>;

export const SelectionPresetSchema = z.object({
  id: z.string().min(1),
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
    .default(["com.apple.Terminal", "com.googlecode.iterm2"]),
  selectionPresets: z.array(SelectionPresetSchema).default(DEFAULT_SELECTION_PRESETS),
  updatedAt: z.number().int().nonnegative(),
});
export type UserPreferences = z.infer<typeof UserPreferencesSchema>;

export const ConversationTypeSchema = z.enum(["chat", "selection"]);
export type ConversationType = z.infer<typeof ConversationTypeSchema>;

export const ConversationSchema = z.object({
  id: z.string().min(1),
  type: ConversationTypeSchema,
  title: z.string().max(200),
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  pinned: z.boolean().default(false),
  /** 仅 type === 'selection' 时有值（默认创建后 +7 天）；转正续聊后置为 null */
  expiresAt: z.number().int().nonnegative().nullable(),
  promotedAt: z.number().int().nonnegative().nullable().default(null),
  sourcePlatform: PlatformSchema.nullable().default(null),
  sourceApp: z.string().max(120).nullable().default(null),
  selectionPresetId: z.string().nullable().default(null),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  deletedAt: z.number().int().nonnegative().nullable().default(null),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const AttachmentKindSchema = z.enum(["image", "document"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentSchema = z.object({
  id: z.string().min(1),
  kind: AttachmentKindSchema,
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  /** R2 对象标识（服务端按 userId 校验归属后再签发临时读取 URL） */
  r2Key: z.string().nullable(),
  /** 文档类附件（PDF/DOCX/TXT/MD）提取的纯文本，用于轻量上下文注入 */
  extractedText: z.string().max(120_000).nullable().default(null),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const WebCitationSchema = z.object({
  index: z.number().int().positive(),
  title: z.string().min(1),
  url: z.string().url(),
  domain: z.string().min(1),
  snippet: z.string(),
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
  id: z.string().min(1),
  conversationId: z.string().min(1),
  role: MessageRoleSchema,
  /** 发给大模型的标准 Markdown 内容 */
  contentMarkdown: z.string(),
  /** 可选：Tiptap WYSIWYG 富文本 JSON AST，用于精准还原用户输入排版 */
  richDocJson: z.record(z.string(), z.unknown()).nullable().default(null),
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
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  deletedAt: z.number().int().nonnegative().nullable().default(null),
});
export type Message = z.infer<typeof MessageSchema>;
