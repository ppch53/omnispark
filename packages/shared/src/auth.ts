import { z } from "zod";
import { PlatformSchema } from "./common.js";
import { UserSchema } from "./domain.js";

export const OAuthProviderSchema = z.enum(["github", "google"]);
export type OAuthProvider = z.infer<typeof OAuthProviderSchema>;

/** GET /api/auth/oauth/:provider/start 查询参数（Web 与原生统一服务端中转 + PKCE S256） */
export const OAuthStartQuerySchema = z.object({
  platform: PlatformSchema,
  redirect: z.enum(["web", "app"]),
  /** PKCE S256 code_challenge（base64url，43~128 字符） */
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  codeChallengeMethod: z.literal("S256").default("S256"),
  /** 发起端生成的防 CSRF 短效单次 state */
  state: z.string().min(16).max(128),
  /** 首次邀请注册时携带邀请码 */
  inviteCode: z.string().min(6).max(64).optional(),
  /** 原生回调通道模式：Android App Links / macOS loopback / iOS SideStore 反向域名 scheme */
  appCallbackMode: z
    .enum(["app_link", "loopback", "custom_scheme"])
    .optional(),
  /** macOS loopback 模式下的本地回调端口（1024..65535） */
  loopbackPort: z.coerce.number().int().min(1024).max(65535).optional(),
});
export type OAuthStartQuery = z.infer<typeof OAuthStartQuerySchema>;

/** POST /api/auth/app/exchange：原生端用服务端签发的 60 秒单次 code + PKCE verifier 换取会话令牌 */
export const AppOAuthExchangeRequestSchema = z.object({
  code: z.string().min(16).max(256),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type AppOAuthExchangeRequest = z.infer<
  typeof AppOAuthExchangeRequestSchema
>;

/** POST /api/auth/key/login */
export const AccessKeyLoginRequestSchema = z.object({
  accessKey: z.string().min(24).max(256),
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type AccessKeyLoginRequest = z.infer<typeof AccessKeyLoginRequestSchema>;

/** 统一会话签发响应：deviceId 由服务端创建设备会话时权威签发 */
export const AuthTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
  deviceId: z.string().min(1),
  user: UserSchema,
});
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

/** POST /api/auth/refresh：刷新令牌轮换（重用旧 refreshToken 将吊销整个设备令牌族） */
export const RefreshTokenRequestSchema = z.object({
  refreshToken: z.string().min(16),
});
export type RefreshTokenRequest = z.infer<typeof RefreshTokenRequestSchema>;

/** POST /api/auth/ws-ticket：Web Cookie 会话换取 30 秒单次 WS 鉴权票据 */
export const WsTicketResponseSchema = z.object({
  ticket: z.string().min(16),
  expiresAt: z.number().int().nonnegative(),
});
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

/* ======================== Device Code Pairing (RFC 8628-inspired) ======================== */

/** 6 位易读大写字母数字短码（服务端生成时推荐避开 0/O/1/I 易混淆字符） */
export const DeviceUserCodeSchema = z.string().regex(/^[A-Z0-9]{6}$/);

export const DeviceCodeStartRequestSchema = z.object({
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type DeviceCodeStartRequest = z.infer<
  typeof DeviceCodeStartRequestSchema
>;

export const DeviceCodeStartResponseSchema = z.object({
  /** 高熵 (>=256-bit) 轮询凭证，与短码分离；仅靠 userCode 无权领取令牌 */
  deviceCode: z.string().min(32),
  userCode: DeviceUserCodeSchema,
  expiresAt: z.number().int().nonnegative(),
  pollIntervalMs: z.number().int().positive(),
});
export type DeviceCodeStartResponse = z.infer<
  typeof DeviceCodeStartResponseSchema
>;

/** 已登录用户在信任设备上审批或拒绝设备配对 */
export const DeviceCodeDecisionRequestSchema = z.object({
  userCode: DeviceUserCodeSchema,
  decision: z.enum(["approve", "deny"]),
});
export type DeviceCodeDecisionRequest = z.infer<
  typeof DeviceCodeDecisionRequestSchema
>;

export const DeviceCodePollRequestSchema = z.object({
  deviceCode: z.string().min(32),
});
export type DeviceCodePollRequest = z.infer<typeof DeviceCodePollRequestSchema>;

export const DeviceCodePollResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    retryAfterMs: z.number().int().positive().optional(),
  }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("consumed") }),
  z.object({
    status: z.literal("approved"),
    auth: AuthTokenResponseSchema,
  }),
]);
export type DeviceCodePollResponse = z.infer<
  typeof DeviceCodePollResponseSchema
>;

/* ======================== Admin Invites & Sub-Accounts ======================== */

export const CreateInviteRequestSchema = z.object({
  note: z.string().max(64).default(""),
  maxUses: z.number().int().min(1).max(20).default(1),
  expiresInHours: z.number().int().min(1).max(720).default(72),
});
export type CreateInviteRequest = z.infer<typeof CreateInviteRequestSchema>;

export const InviteViewSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(6),
  note: z.string(),
  maxUses: z.number().int().positive(),
  usedCount: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type InviteView = z.infer<typeof InviteViewSchema>;

export const CreateMemberAccessKeyRequestSchema = z.object({
  displayName: z.string().min(1).max(64),
  email: z.string().email().nullable().default(null),
});
export type CreateMemberAccessKeyRequest = z.infer<
  typeof CreateMemberAccessKeyRequestSchema
>;

/** 仅在创建或轮换 Access Key 时一次性返回明文，之后服务端仅保留带 pepper 的哈希 */
export const MemberAccessKeyCreatedResponseSchema = z.object({
  user: UserSchema,
  accessKeyOnce: z.string().min(24),
});
export type MemberAccessKeyCreatedResponse = z.infer<
  typeof MemberAccessKeyCreatedResponseSchema
>;

export const DeviceSessionViewSchema = z.object({
  deviceId: z.string().min(1),
  deviceName: z.string(),
  platform: PlatformSchema,
  createdAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
  current: z.boolean(),
});
export type DeviceSessionView = z.infer<typeof DeviceSessionViewSchema>;
