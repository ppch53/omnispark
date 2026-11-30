import { MockBackendAdapter } from "./mock-adapter.js";
import { RealBackendAdapter } from "./real-adapter.js";
import type { OmniSparkBackendAdapter } from "./types.js";

/**
 * Dual-mode data layer selector (`VITE_USE_MOCK=true|false`):
 * - Defaults to `true` (interactive Mock mode) during M1 standalone frontend verification unless `VITE_USE_MOCK === 'false'`.
 * - Setting `VITE_USE_MOCK=false` switches seamlessly with zero UI changes to `RealBackendAdapter` for M2 integration!
 */
export function isMockModeEnabled(): boolean {
  const raw = import.meta.env.VITE_USE_MOCK as string | undefined;
  if (raw === undefined || raw === "") {
    return true;
  }
  return raw.toLowerCase() !== "false" && raw !== "0";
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
