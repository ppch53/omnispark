import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ApiException } from "./errors.js";

export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;
export const LARGE_BODY_LIMIT_BYTES = 2 * 1024 * 1024;

function throw413(): never {
  throw new ApiException(413, "payload_too_large");
}

/**
 * Route prefixes that may carry larger bodies (sync push now; proxy in a later
 * phase). Everything else under /api/* is capped at the default limit.
 */
const LARGE_BODY_PREFIXES = ["/api/sync/push", "/api/proxy"];

export function apiBodyLimit(): MiddlewareHandler {
  const large = bodyLimit({ maxSize: LARGE_BODY_LIMIT_BYTES, onError: throw413 });
  const standard = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT_BYTES, onError: throw413 });
  return async function apiBodyLimitGuard(c, next) {
    const path = c.req.path;
    if (LARGE_BODY_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) {
      return large(c, next);
    }
    return standard(c, next);
  };
}
