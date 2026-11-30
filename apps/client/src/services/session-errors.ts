import { OmniSparkHttpError } from "./types.js";

const SAFE_SELECTION_MESSAGES = new Set([
  "无法读取系统安全存储，请回到主窗口重试",
  "系统安全存储写入失败，请在主窗口重试",
  "请在主窗口管理登录凭据和直连密钥",
  "系统安全存储已达到条目上限",
  "凭据超过系统安全存储的单项大小限制",
]);

/** Only client-owned, redacted messages may cross the selection UI boundary. */
export function selectionSessionErrorMessage(error: unknown): string {
  if (error instanceof OmniSparkHttpError && error.code === "main_window_refresh_required") {
    return "请回到主窗口刷新登录状态";
  }
  if (error instanceof Error && SAFE_SELECTION_MESSAGES.has(error.message)) return error.message;
  return "无法同步主窗口登录状态，请稍后重试";
}

/** Only explicit refresh rejection invalidates a session; transport/storage errors do not. */
export function isTerminalRefreshError(error: unknown): error is OmniSparkHttpError {
  return error instanceof OmniSparkHttpError && (
    (error.status === 401 && ["unauthorized", "refresh_token_reused"].includes(error.code)) ||
    (error.status === 403 && error.code === "account_disabled")
  );
}
