/**
 * @omnispark/server M0 Placeholder
 * Owner: Claude
 * VPS Backend (Hono + WebSocket Sync + SQLite WAL + OAuth/Key + LLM Proxy + SearXNG + CF R2)
 * will be built on branch `feat/be-m1` once M0 contracts are finalized.
 */
import { SELECTION_TTL_MS } from "@omnispark/shared";

export const SERVER_BOOT_META = {
  selectionTtlMs: SELECTION_TTL_MS,
} as const;
