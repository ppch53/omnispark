import type { MiddlewareHandler } from "hono";
import type { AppDeps, AuthContext } from "../deps.js";
import { ApiException } from "../lib/errors.js";
import { validateAccessToken } from "./tokens.js";
import { readCookie, csrfCheck } from "../lib/http-security.js";

export function makeRequireAuth(deps: AppDeps): MiddlewareHandler {
  return async (c, next) => {
    const header = c.req.header("authorization");
    let token: string | null = null;
    let via: "bearer" | "cookie" = "cookie";
    if (header?.startsWith("Bearer ")) {
      token = header.slice("Bearer ".length).trim();
      via = "bearer";
    } else {
      token = readCookie(c, "os_at");
    }
    if (!token) throw new ApiException(401, "unauthorized");
    const result = validateAccessToken(deps.db, deps.clock, deps.config, token);
    if (!result.ok) {
      if (result.reason === "disabled") throw new ApiException(403, "account_disabled");
      throw new ApiException(401, "unauthorized");
    }
    const method = c.req.method;
    if (via === "cookie" && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (!csrfCheck(c, deps.config)) throw new ApiException(403, "csrf_failed");
    }
    const auth: AuthContext = {
      user: result.user,
      deviceId: result.device.id,
      sessionKind: result.device.kind,
      via,
      accessExpiresAt: result.accessExpiresAt,
    };
    c.set("auth", auth);
    await next();
  };
}
