import { z } from "zod";
import { PlatformSchema } from "./common.js";
import { UserSchema } from "./domain.js";

export const OAuthProviderSchema = z.enum(["github", "google"]);
export type OAuthProvider = z.infer<typeof OAuthProviderSchema>;

/**
 * 两段式 OAuth 2.0 服务端中转契约（落实 GPT rev 6 Comment 1）：
 * - Leg A (Client <-> VPS): 客户端发起 PKCE S256 (codeChallenge + clientState)，精确绑定平台与回调通道；
 *   Web 端回调直接设置 HttpOnly Cookie；原生端回调仅交付 OmniSpark 签发的 60 秒单次 code + 原 clientState，
 *   客户端用本地持有的 codeVerifier 调用 POST /api/auth/app/exchange 换取 Bearer 令牌对。
 * - Leg B (VPS <-> 上游 GitHub/Google): 服务端独立生成单次 upstreamState（10 分钟有效，绑定 Leg A 记录）与
 *   服务端 PKCE (S256) upstreamCodeVerifier，上游回调严格锁定单一固定地址
 *   `https://<PUBLIC_ORIGIN>/api/auth/oauth/:provider/callback`。
 */
export const OAuthStartQuerySchema = z
  .object({
    platform: PlatformSchema,
    redirect: z.enum(["web", "app"]),
    /** Leg A: 客户端生成的 PKCE S256 code_challenge（redirect='app' 必填） */
    codeChallenge: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43,128}$/)
      .optional(),
    codeChallengeMethod: z.literal("S256").default("S256"),
    /** Leg A: 客户端生成的防 CSRF 短效单次 state（redirect='app' 必填；Web 端由服务端绑定 HttpOnly 临时 Cookie） */
    state: z.string().min(16).max(128).optional(),
    /** 首次邀请注册时携带邀请码 */
    inviteCode: z.string().min(6).max(64).optional(),
    /** 原生回调通道模式：Android App Links / macOS loopback / iOS SideStore 反向域名 scheme */
    appCallbackMode: z
      .enum(["app_link", "loopback", "custom_scheme"])
      .optional(),
    /** macOS loopback 模式下的本地回调端口（1024..65535） */
    loopbackPort: z.coerce.number().int().min(1024).max(65535).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.redirect === "app") {
      if (!q.codeChallenge) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["codeChallenge"],
          message: "codeChallenge is required when redirect=app",
        });
      }
      if (!q.state) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["state"],
          message: "state is required when redirect=app",
        });
      }
      if (!q.appCallbackMode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["appCallbackMode"],
          message: "appCallbackMode is required when redirect=app",
        });
      }
      if (q.appCallbackMode === "loopback" && !q.loopbackPort) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["loopbackPort"],
          message: "loopbackPort is required when appCallbackMode=loopback",
        });
      }
    }
  });
export type OAuthStartQuery = z.infer<typeof OAuthStartQuerySchema>;

/** POST /api/auth/app/exchange：原生端用服务端签发的 60 秒单次 code + Leg A PKCE verifier 换取会话令牌 */
export const AppOAuthExchangeRequestSchema = z.object({
  code: z.string().min(16).max(256),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type AppOAuthExchangeRequest = z.infer<
  typeof AppOAuthExchangeRequestSchema
>;

/** POST /api/auth/key/login（原生端返 Bearer 令牌对；Web 端可走 Cookie 会话） */
export const AccessKeyLoginRequestSchema = z.object({
  accessKey: z.string().min(24).max(256),
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
});
export type AccessKeyLoginRequest = z.infer<typeof AccessKeyLoginRequestSchema>;

/** 原生 Bearer 会话响应：deviceId 由服务端创建设备会话时权威签发 */
export const AuthTokenResponseSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
  deviceId: z.string().min(1),
  user: UserSchema,
});
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

/**
 * Web Cookie 会话响应（用于 GET /api/auth/me 与 POST /api/auth/web/refresh）：
 * 令牌仅存在于 HttpOnly; Secure; SameSite=Lax Cookie 中，JSON 响应体绝不暴露明文 token。
 */
export const WebSessionResponseSchema = z.object({
  expiresAt: z.number().int().nonnegative(),
  deviceId: z.string().min(1),
  user: UserSchema,
});
export type WebSessionResponse = z.infer<typeof WebSessionResponseSchema>;

/**
 * 原生 Bearer 刷新：POST /api/auth/refresh
 * 请求体传 refreshToken，响应 AuthTokenResponseSchema（原子轮换新对，重用旧 refreshToken 吊销整个设备令牌族）。
 */
export const NativeRefreshTokenRequestSchema = z.object({
  refreshToken: z.string().min(16),
});
export type NativeRefreshTokenRequest = z.infer<
  typeof NativeRefreshTokenRequestSchema
>;

/**
 * Web Cookie 刷新：POST /api/auth/web/refresh
 * 空请求体，依赖 HttpOnly refresh Cookie + Origin/CSRF Header 校验，通过 Set-Cookie 轮换新 Cookie，
 * 响应体为 WebSessionResponseSchema（绝不在 JSON 中下发原始 token）。
 */
export const WebRefreshTokenRequestSchema = z.object({}).strict();
export type WebRefreshTokenRequest = z.infer<
  typeof WebRefreshTokenRequestSchema
>;

/** POST /api/auth/ws-ticket：Web Cookie 会话换取 30 秒单次 WS 鉴权票据 */
export const WsTicketResponseSchema = z.object({
  ticket: z.string().min(16),
  expiresAt: z.number().int().nonnegative(),
});
export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

/* ======================== Device Code Pairing (RFC 8628-inspired) ======================== */

/** 6 位易读大写字母数字短码（服务端生成时推荐剔除 0/O/1/I 易混淆字符） */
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

/**
 * POST /api/auth/device/preview（已鉴权 + 按账号与 IP 严格限流）：
 * 批准前预览待配对设备信息（设备名、平台、脱敏来源提示与到期时间），不产生任何状态变更或令牌签发。
 */
export const DeviceCodePreviewRequestSchema = z.object({
  userCode: DeviceUserCodeSchema,
});
export type DeviceCodePreviewRequest = z.infer<
  typeof DeviceCodePreviewRequestSchema
>;

export const DeviceCodePreviewResponseSchema = z.object({
  userCode: DeviceUserCodeSchema,
  deviceName: z.string().min(1).max(64),
  platform: PlatformSchema,
  /** 脱敏 IP 前缀提示（如 203.0.113.x），帮助用户辨别是否为本人设备 */
  requestedIpHint: z.string().max(64).nullable(),
  requestedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type DeviceCodePreviewResponse = z.infer<
  typeof DeviceCodePreviewResponseSchema
>;

/** POST /api/auth/device/decision：已登录用户在核对 preview 信息后显式审批或拒绝 */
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
