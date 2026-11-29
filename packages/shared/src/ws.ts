import { z } from "zod";
import {
  ConversationSchema,
  MessageSchema,
  UserPreferencesSchema,
} from "./domain.js";

/** 客户端 -> 服务端 WebSocket 帧（鉴权禁止放在 URL Query，必须走首帧 auth） */
export const WsClientFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth"),
    token: z.string().min(1),
    deviceId: z.string().min(1),
  }),
  z.object({
    type: z.literal("ping"),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("sync:ack"),
    cursor: z.number().int().nonnegative(),
  }),
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

/** 服务端 -> 客户端 WebSocket 实时推送帧 */
export const WsServerFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("auth:ok"),
    userId: z.string().min(1),
    latestCursor: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("auth:error"),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("sync:delta"),
    cursor: z.number().int().nonnegative(),
    conversations: z.array(ConversationSchema).default([]),
    messages: z.array(MessageSchema).default([]),
    preferences: UserPreferencesSchema.nullable().default(null),
  }),
  z.object({
    type: z.literal("selection:purged"),
    expiredConversationIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal("providers:changed"),
  }),
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;
