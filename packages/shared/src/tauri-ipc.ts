import { z } from "zod";
import { PlatformSchema } from "./common.js";

/**
 * Tauri v2 前端 (apps/client/src) <-> 原生层 (apps/client/src-tauri) 桥接契约
 *
 * 通用规范：
 * 1. 所有带参命令统一仅接收单个 `payload` 参数：frontend 调用 `invoke(cmd, { payload })`，
 *    Rust 侧结构体标记 `#[serde(rename_all = "camelCase")]`。
 * 2. 所有命令失败返回 `NativeErrorSchema`。
 * 3. 冷/热启动意图（`android_process_text` / `oauth_callback` / `open_conversation`）统一由原生层先入队，
 *    并**仅 emit `native://intent-queued`** 作为唤醒信号；前端启动和收到该信号时统一调用
 *    `take_pending_native_intents()` 按 `id` 去重消费，杜绝事件与队列双重触发。
 * 4. 瞬态 UI 事件（`selection-toolbar-show` / `selection-window-hidden` / `mac-permission-changed`）不入队列，直接 `emit_to`。
 */

export const TAURI_WINDOWS = {
  MAIN: "main",
  SELECTION: "selection",
} as const;

export const TAURI_EVENTS = {
  /** 瞬态 UI 事件（仅发往对应窗口，不入队列） */
  MAC_SELECTION_TOOLBAR_SHOW: "native://selection-toolbar-show",
  SELECTION_WINDOW_HIDDEN: "native://selection-window-hidden",
  MAC_PERMISSION_CHANGED: "native://mac-permission-changed",
  /** 唯一队列唤醒信号：前端收到后调用 take_pending_native_intents() 消费全部入队意图 */
  NATIVE_INTENT_QUEUED: "native://intent-queued",
} as const;

export const TAURI_COMMANDS = {
  GET_PLATFORM_CAPABILITIES: "get_platform_capabilities",
  GET_LAUNCH_CONTEXT: "get_launch_context",
  TAKE_PENDING_NATIVE_INTENTS: "take_pending_native_intents",
  GET_MAC_PERMISSIONS: "get_mac_permissions",
  OPEN_MAC_ACCESSIBILITY_SETTINGS: "open_mac_accessibility_settings",
  SET_MAC_SELECTION_CONFIG: "set_mac_selection_config",
  EXPAND_SELECTION_WINDOW: "expand_selection_window",
  RESIZE_SELECTION_WINDOW: "resize_selection_window",
  HIDE_SELECTION_WINDOW: "hide_selection_window",
  SET_SELECTION_WINDOW_PINNED: "set_selection_window_pinned",
  PROMOTE_SELECTION_TO_MAIN_WINDOW: "promote_selection_to_main_window",
  DISMISS_ANDROID_SHEET: "dismiss_android_sheet",
} as const;

/* ======================== Common Native Types ======================== */

export const NativeErrorCodeSchema = z.enum([
  "permission_denied",
  "unsupported_platform",
  "not_found",
  "invalid_state",
  "internal",
]);
export type NativeErrorCode = z.infer<typeof NativeErrorCodeSchema>;

export const NativeErrorSchema = z.object({
  code: NativeErrorCodeSchema,
  message: z.string().min(1),
});
export type NativeError = z.infer<typeof NativeErrorSchema>;

/** 逻辑桌面坐标矩形：主屏左上角为原点，y 轴向下，单位逻辑点 (LogicalPosition/LogicalSize) */
export const LogicalRectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type LogicalRect = z.infer<typeof LogicalRectSchema>;

export const MonitorInfoSchema = z.object({
  scaleFactor: z.number().positive(),
  /** 已扣除菜单栏与 Dock 的可用工作区 */
  workArea: LogicalRectSchema,
});
export type MonitorInfo = z.infer<typeof MonitorInfoSchema>;

export const SelectionPlacementSchema = z.enum(["above", "below"]);
export type SelectionPlacement = z.infer<typeof SelectionPlacementSchema>;

/* ======================== Events & Unified Intent Queue ======================== */

export const MAX_NATIVE_SELECTION_CHARS = 20_000;

export const MacSelectionToolbarEventSchema = z.object({
  selectionId: z.string().min(1),
  text: z.string().min(1).max(MAX_NATIVE_SELECTION_CHARS),
  truncated: z.boolean(),
  anchorRect: LogicalRectSchema,
  monitor: MonitorInfoSchema,
  placement: SelectionPlacementSchema,
  sourceApp: z.string().nullable(),
  sourceAppName: z.string().nullable(),
  selectionMethod: z.enum(["ax", "clipboard"]),
});
export type MacSelectionToolbarEvent = z.infer<
  typeof MacSelectionToolbarEventSchema
>;

export const SelectionHideReasonSchema = z.enum([
  "outside_click",
  "escape",
  "app_switch",
  "new_selection",
  "back",
  "command",
]);
export type SelectionHideReason = z.infer<typeof SelectionHideReasonSchema>;

export const SelectionWindowHiddenEventSchema = z.object({
  selectionId: z.string().min(1).nullable(),
  reason: SelectionHideReasonSchema,
});
export type SelectionWindowHiddenEvent = z.infer<
  typeof SelectionWindowHiddenEventSchema
>;

export const AndroidProcessTextEventSchema = z.object({
  text: z.string().min(1).max(MAX_NATIVE_SELECTION_CHARS),
  truncated: z.boolean(),
  /** 与 SelectionPreset.id 对齐（如 'translate' | 'explain'） */
  presetId: z.string().min(1).max(64),
  readOnly: z.boolean(),
  sourcePackage: z.string().nullable().default(null),
});
export type AndroidProcessTextEvent = z.infer<
  typeof AndroidProcessTextEventSchema
>;

export const OpenConversationEventSchema = z.object({
  conversationId: z.string().min(1),
  focusMessageId: z.string().min(1).nullable().default(null),
});
export type OpenConversationEvent = z.infer<typeof OpenConversationEventSchema>;

export const OAuthCallbackEventSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** OmniSpark 服务端签发的 60 秒一次性兑换码（非上游 OAuth token） */
    code: z.string().min(1),
    state: z.string().min(1),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    errorDescription: z.string().optional(),
    state: z.string().optional(),
  }),
]);
export type OAuthCallbackEvent = z.infer<typeof OAuthCallbackEventSchema>;

export const MacPermissionsSchema = z.object({
  accessibility: z.enum(["granted", "denied"]),
});
export type MacPermissions = z.infer<typeof MacPermissionsSchema>;

export const MacPermissionChangedEventSchema = MacPermissionsSchema;
export type MacPermissionChangedEvent = z.infer<
  typeof MacPermissionChangedEventSchema
>;

export const NativeIntentSchema = z.discriminatedUnion("kind", [
  z.object({
    id: z.string().min(1),
    receivedAt: z.number().int().nonnegative(),
    kind: z.literal("android_process_text"),
    payload: AndroidProcessTextEventSchema,
  }),
  z.object({
    id: z.string().min(1),
    receivedAt: z.number().int().nonnegative(),
    kind: z.literal("oauth_callback"),
    payload: OAuthCallbackEventSchema,
  }),
  z.object({
    id: z.string().min(1),
    receivedAt: z.number().int().nonnegative(),
    kind: z.literal("open_conversation"),
    payload: OpenConversationEventSchema,
  }),
]);
export type NativeIntent = z.infer<typeof NativeIntentSchema>;

/* ======================== Command Payloads & Responses ======================== */

/** get_platform_capabilities() -> PlatformCapabilities */
export const PlatformCapabilitiesSchema = z.object({
  platform: PlatformSchema,
  supportsGlobalSelection: z.boolean(),
  supportsFloatingMiniToolbar: z.boolean(),
  supportsProcessTextMenu: z.boolean(),
  /** iOS SideStore 无 APNs 后台常驻，为 false；回到前台必须重连 WS 并 pull */
  supportsBackgroundSync: z.boolean(),
  supportsAccessibilityPermission: z.boolean(),
  appVersion: z.string().min(1),
  osVersion: z.string().min(1),
});
export type PlatformCapabilities = z.infer<typeof PlatformCapabilitiesSchema>;

/** get_launch_context() -> LaunchContext */
export const LaunchContextSchema = z.object({
  mode: z.enum(["main", "process_text_sheet", "selection_panel"]),
});
export type LaunchContext = z.infer<typeof LaunchContextSchema>;

/** take_pending_native_intents() -> TakePendingIntentsResponse */
export const TakePendingIntentsResponseSchema = z.object({
  intents: z.array(NativeIntentSchema),
});
export type TakePendingIntentsResponse = z.infer<
  typeof TakePendingIntentsResponseSchema
>;

/** set_mac_selection_config({ payload }) -> void */
export const MacSelectionConfigPayloadSchema = z.object({
  enabled: z.boolean(),
  triggerMode: z.enum(["auto", "modifier", "shortcut"]).default("auto"),
  modifierKey: z.enum(["option", "command", "control", "shift"]).nullable().default(null),
  globalShortcut: z.string().max(64).nullable().default(null),
  minChars: z.number().int().min(1).max(50).default(2),
  autoHideMs: z.number().int().min(1000).max(60_000).nullable().default(null),
  appBlacklist: z.array(z.string().max(128)).max(100),
});
export type MacSelectionConfigPayload = z.infer<
  typeof MacSelectionConfigPayloadSchema
>;

/** expand_selection_window({ payload }) -> ExpandSelectionWindowResponse */
export const ExpandSelectionWindowPayloadSchema = z.object({
  selectionId: z.string().min(1),
  presetId: z.string().min(1),
  width: z.number().positive().max(1200),
  height: z.number().positive().max(1200),
});
export type ExpandSelectionWindowPayload = z.infer<
  typeof ExpandSelectionWindowPayloadSchema
>;

export const ExpandSelectionWindowResponseSchema = z.object({
  placement: SelectionPlacementSchema,
  frame: LogicalRectSchema,
});
export type ExpandSelectionWindowResponse = z.infer<
  typeof ExpandSelectionWindowResponseSchema
>;

/** resize_selection_window({ payload }) -> void */
export const ResizeSelectionWindowPayloadSchema = z.object({
  selectionId: z.string().min(1),
  height: z.number().positive().max(1200),
});
export type ResizeSelectionWindowPayload = z.infer<
  typeof ResizeSelectionWindowPayloadSchema
>;

/** hide_selection_window({ payload }) -> void */
export const HideSelectionWindowPayloadSchema = z.object({
  selectionId: z.string().min(1).nullable().default(null),
});
export type HideSelectionWindowPayload = z.infer<
  typeof HideSelectionWindowPayloadSchema
>;

/** set_selection_window_pinned({ payload }) -> void */
export const SetSelectionWindowPinnedPayloadSchema = z.object({
  pinned: z.boolean(),
});
export type SetSelectionWindowPinnedPayload = z.infer<
  typeof SetSelectionWindowPinnedPayloadSchema
>;

/** promote_selection_to_main_window({ payload }) -> void */
export const PromoteSelectionToMainWindowPayloadSchema = z.object({
  conversationId: z.string().min(1),
  focusMessageId: z.string().min(1).nullable().default(null),
});
export type PromoteSelectionToMainWindowPayload = z.infer<
  typeof PromoteSelectionToMainWindowPayloadSchema
>;

/** dismiss_android_sheet({ payload }) -> void */
export const DismissAndroidSheetPayloadSchema = z.object({
  /** 仅当 readOnly === false 时支持将结果写回来源输入框 */
  replacementText: z.string().max(MAX_NATIVE_SELECTION_CHARS).optional(),
});
export type DismissAndroidSheetPayload = z.infer<
  typeof DismissAndroidSheetPayloadSchema
>;
