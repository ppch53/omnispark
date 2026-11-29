import { z } from "zod";

/** 划词临时记录保留时长：7 天（毫秒） */
export const SELECTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 墓碑（含过期清理与手动删除）保留时长：30 天（毫秒） */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 设备配对码有效期：5 分钟（毫秒） */
export const DEVICE_CODE_TTL_MS = 5 * 60 * 1000;

/** 单条同步推送批处理上限 */
export const SYNC_PUSH_LIMITS = {
  MAX_CONVERSATIONS: 200,
  MAX_MESSAGES: 500,
  MAX_BODY_BYTES: 2 * 1024 * 1024,
  PULL_SOFT_MAX_BYTES: 1024 * 1024,
  WS_DELTA_MAX_BYTES: 256 * 1024,
} as const;

/** 上游 SSE 出站数据量与时长预算（超限立即中止上游并下发 stream_budget_exceeded） */
export const SSE_STREAM_LIMITS = {
  MAX_EVENT_BYTES: 256 * 1024,
  MAX_TOTAL_BYTES: 16 * 1024 * 1024,
  IDLE_TIMEOUT_MS: 120_000,
  MAX_DURATION_MS: 600_000,
} as const;

export const PlatformSchema = z.enum(["macos", "android", "ios", "web"]);
export type Platform = z.infer<typeof PlatformSchema>;

/** 仅允许 http / https 协议的安全 URL（阻断 javascript: / data: / file: 等危险协议） */
export const SafeHttpUrlSchema = z
  .string()
  .url()
  .refine(
    (raw) => {
      try {
        const u = new URL(raw);
        return (
          (u.protocol === "https:" || u.protocol === "http:") &&
          !u.username &&
          !u.password
        );
      } catch {
        return false;
      }
    },
    { message: "URL must use http or https without embedded credentials" },
  );

/** 仅允许 https / http / mailto 的外链协议（用于富文本 link mark） */
export const SafeLinkHrefSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (raw) => {
      try {
        const u = new URL(raw);
        if (u.protocol === "mailto:") return true;
        return (
          (u.protocol === "https:" || u.protocol === "http:") &&
          !u.username &&
          !u.password
        );
      } catch {
        return false;
      }
    },
    { message: "Link href must use https, http, or mailto protocol" },
  );

/**
 * 统一 REST 非 2xx 错误响应体（落实 GPT §7.3 脱敏边界）：
 * - message 与 details 严禁透传上游原始响应体、私钥/令牌片段或成员不可见的私有 URL；
 * - details 仅允许结构化的脱敏诊断标量/字段（如校验失败字段路径、剩余配额等）。
 */
const SafeErrorDetailValueSchema = z.union([
  z.string().max(256),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string().max(128)).max(20),
]);

export const ApiErrorSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1).max(64),
        message: z.string().min(1).max(256),
        retryable: z.boolean().optional(),
        retryAfterSec: z.number().int().nonnegative().optional(),
        details: z.record(z.string().max(64), SafeErrorDetailValueSchema).optional(),
      })
      .strict(),
  })
  .strict();
export type ApiError = z.infer<typeof ApiErrorSchema>;
