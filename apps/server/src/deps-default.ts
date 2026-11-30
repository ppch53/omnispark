import type { AppDeps } from "./deps.js";
import type { Db } from "./db/database.js";
import type { Clock } from "./clock.js";
import type { AppConfig } from "./config.js";
import { createLogger } from "./lib/logger.js";
import { StreamRegistry } from "./streams.js";
import { createOutboundClient } from "./net/outbound.js";
import { R2ObjectStore } from "./storage/r2.js";
import { createWorkerExtractor } from "./attachments/extractor.js";
import { createRateLimiter } from "./lib/ratelimit.js";
import { WsHub } from "./ws/hub.js";
import { SSE_STREAM_LIMITS } from "@omnispark/shared";



export function createDefaultDeps(config: AppConfig, db: Db, clock: Clock): AppDeps {
  return {
    config,
    db,
    clock,
    logger: createLogger(config.logLevel),
    objectStore: config.r2
      ? new R2ObjectStore({
          endpoint: config.r2.endpoint,
          bucket: config.r2.bucketName,
          accessKeyId: config.r2.accessKeyId,
          secretAccessKey: config.r2.secretAccessKey,
          accountId: config.r2.accountId,
        })
      : null,
    outbound: createOutboundClient({ maxConcurrentPerUser: 6, maxConcurrentGlobal: 64 }),
    fixedFetch: fetch,
    hub: new WsHub(),
    streams: new StreamRegistry(),
    limiter: createRateLimiter(clock),
    limits: {
      sse: {
        MAX_EVENT_BYTES: SSE_STREAM_LIMITS.MAX_EVENT_BYTES,
        MAX_TOTAL_BYTES: SSE_STREAM_LIMITS.MAX_TOTAL_BYTES,
        IDLE_TIMEOUT_MS: SSE_STREAM_LIMITS.IDLE_TIMEOUT_MS,
        MAX_DURATION_MS: SSE_STREAM_LIMITS.MAX_DURATION_MS,
      },
      ssePingMs: 15_000,
      search: { requestBudgetMs: 8_000, engineTimeoutMs: 5_000, pageTimeoutMs: 5_000 },
    },
    extractor: createWorkerExtractor(),
  };
}
