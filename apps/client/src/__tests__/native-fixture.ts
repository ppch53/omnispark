import type { AuthTokenResponse, NativeIntent, Platform, User } from "@omnispark/shared";
import { vi } from "vitest";
import type { TauriRuntimeAdapter } from "../services/tauri-bridge.js";

export const nativeUser: User = {
  id: "native-user", email: "native@example.com", displayName: "Native",
  avatarUrl: null, role: "admin", disabled: false, createdAt: 1_700_000_000_000,
};

export function nativeTokens(suffix = "old"): AuthTokenResponse {
  return {
    accessToken: `access-${suffix}`, refreshToken: `refresh-token-${suffix}`,
    expiresAt: Date.now() + 15 * 60_000, deviceId: "native-device", user: nativeUser,
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Implements the M3 IPC contract, including a shared, serialized OS vault. */
export function nativeRuntime(label = "main", platform: Platform = "macos") {
  const entries: Record<string, string> = {};
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
  let intents: NativeIntent[] = [];
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    const payload = args?.payload as Record<string, string> | undefined;
    switch (cmd) {
      case "secure_store_load": return { entries: { ...entries } };
      case "secure_store_set": entries[payload!.key!] = payload!.value!; return null;
      case "secure_store_remove": delete entries[payload!.key!]; return null;
      case "secure_store_clear_prefix":
        for (const key of Object.keys(entries)) if (key.startsWith(payload!.prefix!)) delete entries[key];
        return null;
      case "start_oauth_loopback": return { port: 49152, redirectUri: "http://127.0.0.1:49152/auth/callback" };
      case "get_platform_capabilities": return {
        platform, supportsGlobalSelection: false, supportsFloatingMiniToolbar: false,
        supportsProcessTextMenu: platform === "android", supportsBackgroundSync: true,
        supportsAccessibilityPermission: false, appVersion: "0.1.0", osVersion: "test",
      };
      case "get_launch_context": return { mode: label === "selection" ? "selection_panel" : "main" };
      case "take_pending_native_intents": { const batch = intents; intents = []; return { intents: batch }; }
      default: return null;
    }
  });
  const runtime: TauriRuntimeAdapter = {
    getWindowLabel: () => label,
    invoke: invoke as TauriRuntimeAdapter["invoke"],
    listen: async <T>(event: string, handler: (event: { payload: T }) => void) => {
      const callbacks = listeners.get(event) ?? new Set();
      const callback = handler as (event: { payload: unknown }) => void;
      callbacks.add(callback);
      listeners.set(event, callbacks);
      return () => { callbacks.delete(callback); };
    },
  };
  return {
    runtime, invoke, entries, queue: (batch: NativeIntent[]) => { intents = batch; },
    emit: (event: string, payload: unknown) => {
      for (const handler of listeners.get(event) ?? []) handler({ payload });
    },
  };
}
