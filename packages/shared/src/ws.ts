import { z } from "zod";
import {
  ConversationSchema,
  MessageSchema,
  UserPreferencesSchema,
} from "./domain.js";

export const WS_CLOSE_CODES = {
  UNAUTHORIZED: 4001,
  REVOKED: 4003,
  REPLACED: 4009,
} as const;

export const WS_HEARTBEAT_MS = {
  AUTH_TIMEOUT: 5_000,
  CLIENT_PING_INTERVAL: 25_000,
  SERVER_IDLE_TIMEOUT: 60_000,
} as const;

export const WsAuthErrorReasonSchema = z.enum([
  "invalid_token",
  "expired",
  "revoked",
  "timeout",
]);
export type WsAuthErrorReason = z.infer<typeof WsAuthErrorReasonSchema>;

/**
 * 客户端 -> 服务端 WebSocket 帧：
 * - 鉴权禁止拼接在 URL Query，必须走首帧 auth
 * - 原生端使用 token；Web Cookie 会话通过 POST /api/auth/ws-ticket 换取 30 秒单次 ticket
 * - deviceId 由服务端从已校验的 token/ticket 中提取，禁止客户端自报
 */
export const WsClientFrameSchema = z
  .discriminatedUnion("type", [
    z
      .object({
        type: z.literal("auth"),
        token: z.string().min(1).optional(),
        ticket: z.string().min(16).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("ping"),
        ts: z.number().int().nonnegative(),
      })
      .strict(),
    /** 仅用于服务端记录各设备游标做诊断，不影响投递正确性 */
    z
      .object({
        type: z.literal("sync:ack"),
        cursor: z.number().int().nonnegative(),
      })
      .strict(),
  ])
  .superRefine((frame, ctx) => {
    if (frame.type === "auth" && Boolean(frame.token) === Boolean(frame.ticket)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "auth frame must specify exactly one of token or ticket",
      });
    }
  });
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

/**
 * 服务端 -> 客户端 WebSocket 实时推送帧：
 * - 7 天到期清理产生的带游标墓碑（deletedAt + purgedAt）统一通过 sync:delta 与 HTTP pull 下发
 * - 单次增量体积超过 256 KiB 时改发 sync:hint，客户端收到后主动调用 GET /api/sync/pull
 */
export const WsServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth:ok"),
    userId: z.string().min(1),
    deviceId: z.string().min(1),
    syncEpoch: z.string().min(1).max(64),
    latestCursor: z.number().int().nonnegative(),
    minValidCursor: z.number().int().nonnegative(),
    serverTime: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("auth:error"),
    reason: WsAuthErrorReasonSchema,
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("sync:delta"),
    /** 本帧覆盖游标起点（不含）；若 fromCursor !== localCursor 客户端应丢弃并立即 pull */
    fromCursor: z.number().int().nonnegative(),
    cursor: z.number().int().nonnegative(),
    conversations: z.array(ConversationSchema).default([]),
    messages: z.array(MessageSchema).default([]),
    preferences: UserPreferencesSchema.nullable().default(null),
  }),
  z.object({
    type: z.literal("sync:hint"),
    latestCursor: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("providers:changed"),
  }),
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;
