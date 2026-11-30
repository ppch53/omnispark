import type { Db } from "./db/database.js";
import type { Clock } from "./clock.js";
import type { AppConfig } from "./config.js";
import type { Logger } from "./lib/logger.js";
import type { StreamRegistry } from "./streams.js";
import type { RateLimiter } from "./lib/ratelimit.js";
import type { WsHub } from "./ws/hub.js";
import type { UserRow, DeviceSessionRow } from "./auth/rows.js";

export type { ObjectStore } from "./storage/object-store.js";
import type { ObjectStore } from "./storage/object-store.js";

export interface OutboundClient {
  hasCapacity?(userId: string): boolean;
  validateUrl?(url: string): boolean;
  request(
    url: string,
    init: {
      method: "GET" | "POST";
      headers?: Record<string, string>;
      body?: string;
      userId: string;
      signal?: AbortSignal;
      connectTimeoutMs?: number;
      headersTimeoutMs?: number;
      bodyTimeoutMs?: number;
      totalTimeoutMs?: number;
    },
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    body: AsyncIterable<Uint8Array>;
    release(): void;
  }>;
  readBody(
    res: { body: AsyncIterable<Uint8Array>; release(): void },
    maxBytes: number,
  ): Promise<Uint8Array>;
}

export interface SearchLimits {
  requestBudgetMs: number;
  engineTimeoutMs: number;
  pageTimeoutMs: number;
}

export interface DocumentExtractor {
  extract(input: { mime: string; bytes: Uint8Array }): Promise<string>;
}

export interface AppDeps {
  config: AppConfig;
  db: Db;
  clock: Clock;
  logger: Logger;
  objectStore: ObjectStore | null;
  outbound: OutboundClient;
  fixedFetch: typeof fetch;
  hub: WsHub;
  streams: StreamRegistry;
  limiter: RateLimiter;
  limits: {
    sse: {
      MAX_EVENT_BYTES: number;
      MAX_TOTAL_BYTES: number;
      IDLE_TIMEOUT_MS: number;
      MAX_DURATION_MS: number;
    };
    ssePingMs: number;
    wsAuthTimeoutMs?: number;
    wsIdleTimeoutMs?: number;
    search?: Partial<SearchLimits>;
  };
  extractor: DocumentExtractor;
}

export interface AuthContext {
  user: UserRow;
  deviceId: string;
  sessionKind: "web" | "native";
  via: "bearer" | "cookie";
  accessExpiresAt: number;
}

export type AppVariables = {
  auth: AuthContext;
};
