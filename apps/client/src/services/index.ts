import { MockBackendAdapter } from "./mock-adapter.js";
import { RealBackendAdapter } from "./real-adapter.js";
import type { OmniSparkBackendAdapter } from "./types.js";

/**
 * Dual-mode data layer selector (`VITE_USE_MOCK=true|false`):
 * - Fail-safe default is `false` (`RealBackendAdapter`) so production/deployment builds NEVER
 *   accidentally boot into the Mock demo workspace.
 * - Standalone frontend demos explicitly opt in with `VITE_USE_MOCK=true` (or `1`).
 */
export function isMockModeEnabled(
  env: { VITE_USE_MOCK?: string; PROD?: boolean } = import.meta.env as {
    VITE_USE_MOCK?: string;
    PROD?: boolean;
  },
): boolean {
  const raw = env.VITE_USE_MOCK?.trim().toLowerCase();
  if (raw === "true" || raw === "1") {
    return true;
  }
  return false;
}

export const mockBackendInstance = new MockBackendAdapter();
export const realBackendInstance = new RealBackendAdapter();

export const backendAdapter: OmniSparkBackendAdapter = isMockModeEnabled()
  ? mockBackendInstance
  : realBackendInstance;

export * from "./types.js";
export * from "./sync-engine.js";
export * from "./tauri-bridge.js";
export * from "./sse.js";
export { MockBackendAdapter, RealBackendAdapter };
