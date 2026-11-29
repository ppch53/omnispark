import { z } from "zod";
import { PlatformSchema } from "./domain.js";

/**
 * Tauri v2 前端 (apps/client/src) <-> 原生层 (apps/client/src-tauri) 桥接契约
 * - macOS: 鼠标划词浮现无焦点小工具栏 (NSPanel + AXUIElement)
 * - Android: 系统选中菜单 (Intent.ACTION_PROCESS_TEXT) 弹出半屏悬浮卡片
 * - iOS (SideStore): 单 Bundle ID，不支持全局划词，仅提供深度链接 OAuth 回调
 */

export const TAURI_EVENTS = {
  MAC_SELECTION_TOOLBAR_SHOW: "native://selection-toolbar-show",
  ANDROID_PROCESS_TEXT: "native://android-process-text",
  OPEN_CONVERSATION: "native://open-conversation",
  OAUTH_CALLBACK: "native://oauth-callback",
} as const;

export const TAURI_COMMANDS = {
  GET_PLATFORM_CAPABILITIES: "get_platform_capabilities",
  SET_MAC_SELECTION_CONFIG: "set_mac_selection_config",
  EXPAND_SELECTION_WINDOW: "expand_selection_window",
  HIDE_SELECTION_WINDOW: "hide_selection_window",
  PROMOTE_SELECTION_TO_MAIN_WINDOW: "promote_selection_to_main_window",
  GET_PENDING_ANDROID_SELECTION: "get_pending_android_selection",
  DISMISS_ANDROID_SHEET: "dismiss_android_sheet",
} as const;

export const PlatformCapabilitiesSchema = z.object({
  platform: PlatformSchema,
  supportsGlobalSelection: z.boolean(),
  supportsFloatingMiniToolbar: z.boolean(),
  supportsProcessTextMenu: z.boolean(),
  appVersion: z.string(),
});
export type PlatformCapabilities = z.infer<typeof PlatformCapabilitiesSchema>;

export const MacSelectionToolbarEventSchema = z.object({
  text: z.string().min(1),
  /** 屏幕坐标（用于将无焦点胶囊条定位到选中文字附近） */
  x: z.number(),
  y: z.number(),
  sourceApp: z.string().nullable(),
});
export type MacSelectionToolbarEvent = z.infer<
  typeof MacSelectionToolbarEventSchema
>;

export const AndroidProcessTextEventSchema = z.object({
  text: z.string().min(1),
  action: z.enum(["translate", "explain"]),
  sourcePackage: z.string().nullable().default(null),
});
export type AndroidProcessTextEvent = z.infer<
  typeof AndroidProcessTextEventSchema
>;

export const MacSelectionConfigPayloadSchema = z.object({
  enabled: z.boolean(),
  appBlacklist: z.array(z.string()),
});
export type MacSelectionConfigPayload = z.infer<
  typeof MacSelectionConfigPayloadSchema
>;

export const OAuthCallbackEventSchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
});
export type OAuthCallbackEvent = z.infer<typeof OAuthCallbackEventSchema>;
