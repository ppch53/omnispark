import { sessionStorageVault } from "../lib/local-vault.js";
import { isTerminalRefreshError } from "./session-errors.js";
import { nativeBridge } from "./tauri-bridge.js";
import type { OmniSparkBackendAdapter } from "./types.js";

export const NATIVE_RENEWAL_MARGIN_MS = 2 * 60_000;
const RETRY_MS = 30_000;

/** One owner per main-window session; timers and resume events share one refresh. */
export function startNativeSessionRenewal(
  adapter: Pick<OmniSparkBackendAdapter, "refreshSession">,
  options: { isCurrent: () => boolean; onExpired: () => void },
): () => void {
  if (!nativeBridge.isNativeTauri() || !nativeBridge.isMainWindow()) return () => undefined;
  let disposed = false;
  let refreshing = false;
  let retryAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => { void check(); }, Math.max(1, delay));
  };
  const stop = () => {
    disposed = true;
    clearTimeout(timer);
    clearInterval(wakeCheck);
    unlistenTokenWrites();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", onResume);
    window.removeEventListener("pageshow", onResume);
    window.removeEventListener("online", onResume);
  };
  const check = async () => {
    if (disposed || refreshing) return;
    if (!options.isCurrent() || !nativeBridge.isNativeTauri() || !nativeBridge.isMainWindow()) {
      stop();
      return;
    }
    const tokens = sessionStorageVault.getNativeTokens();
    if (!tokens) {
      stop();
      options.onExpired();
      return;
    }
    const now = Date.now();
    const pendingWriteAt = sessionStorageVault.getPendingNativeTokenWriteRetryAt();
    const due = pendingWriteAt ?? Math.max(tokens.expiresAt - NATIVE_RENEWAL_MARGIN_MS, retryAt);
    if (due > now) {
      schedule(due - now);
      return;
    }
    refreshing = true;
    try {
      if (pendingWriteAt !== null) {
        // Rotation already consumed the old refresh token. Persist the current
        // in-memory pair before making another request that could rotate it.
        await sessionStorageVault.retryPendingNativeTokenWrite();
      } else {
        await adapter.refreshSession();
      }
      retryAt = 0;
    } catch (error) {
      if (disposed || !options.isCurrent()) return;
      if (isTerminalRefreshError(error)) {
        stop();
        options.onExpired();
        return;
      }
      // A sleeping/offline device or unavailable Keychain must not erase credentials.
      retryAt = Date.now() + RETRY_MS;
    } finally {
      refreshing = false;
    }
    if (!disposed && options.isCurrent()) {
      const latest = sessionStorageVault.getNativeTokens();
      const nextDue = sessionStorageVault.getPendingNativeTokenWriteRetryAt() ?? Math.max(retryAt, (latest?.expiresAt ?? Date.now()) - NATIVE_RENEWAL_MARGIN_MS);
      schedule(Math.max(RETRY_MS, nextDue - Date.now()));
    }
  };
  const onResume = () => { void check(); };
  const onVisibility = () => {
    if (document.visibilityState === "visible") onResume();
  };
  // Catch wall-clock jumps and system wake even when WebView visibility stays unchanged.
  const wakeCheck = setInterval(onResume, 60_000);
  // Also catch rotations initiated by ordinary HTTP/SSE requests or boot.
  const unlistenTokenWrites = sessionStorageVault.onNativeTokenWriteChange(onResume);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onResume);
  window.addEventListener("pageshow", onResume);
  window.addEventListener("online", onResume);
  void check();
  return stop;
}
