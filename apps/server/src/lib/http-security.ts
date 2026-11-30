import type { Context, MiddlewareHandler } from "hono";
import type { AppConfig } from "../config.js";
import { timingSafeEqualStr } from "./crypto.js";

export interface CookieOptions {
  path?: string;
  maxAge?: number;
  httpOnly?: boolean;
  sameSite?: "Lax" | "Strict" | "None";
  secure?: boolean;
}

export function serializeCookie(name: string, value: string, opts: CookieOptions): string {
  const parts = [`${name}=${value}`];
  parts.push(`Path=${opts.path ?? "/"}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (opts.httpOnly !== false) parts.push("HttpOnly");
  parts.push(`SameSite=${opts.sameSite ?? "Lax"}`);
  if (opts.secure !== false) parts.push("Secure");
  return parts.join("; ");
}

export function setCookieHeader(c: Context, cookies: string[]): void {
  for (const cookie of cookies) {
    c.header("set-cookie", cookie, { append: true });
  }
}

export function readCookie(c: Context, name: string): string | null {
  const header = c.req.header("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** Origin (or Referer origin fallback) must equal PUBLIC_ORIGIN. */
export function originMatchesPublic(c: Context, config: AppConfig): boolean {
  const origin = c.req.header("origin");
  if (origin) {
    return origin.replace(/\/+$/, "") === config.publicOrigin;
  }
  const referer = c.req.header("referer");
  if (referer) {
    try {
      const u = new URL(referer);
      return u.origin === config.publicOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * CSRF for cookie-authenticated mutating requests: Origin must match
 * PUBLIC_ORIGIN and X-CSRF-Token must equal the os_csrf cookie (timing-safe).
 */
export function csrfCheck(c: Context, config: AppConfig): boolean {
  if (!originMatchesPublic(c, config)) return false;
  const header = c.req.header("x-csrf-token");
  const cookie = readCookie(c, "os_csrf");
  if (!header || !cookie) return false;
  return timingSafeEqualStr(header, cookie);
}

export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    if (!c.res.headers.has("cache-control")) {
      c.header("Cache-Control", "no-store");
    }
  };
}

export function corsMiddleware(config: AppConfig): MiddlewareHandler {
  const corsOrigins = new Set(
    [...config.allowedOrigins].filter((o) => o !== config.publicOrigin),
  );
  return async (c, next) => {
    const origin = c.req.header("origin");
    const allowed = origin !== undefined && corsOrigins.has(origin) ? origin : null;
    if (c.req.method === "OPTIONS" && c.req.path.startsWith("/api/")) {
      if (!allowed) {
        return c.body(null, 204);
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": allowed,
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-CSRF-Token",
          "Access-Control-Max-Age": "600",
          Vary: "Origin",
        },
      });
    }
    await next();
    if (allowed) {
      c.header("Access-Control-Allow-Origin", allowed);
      c.header("Access-Control-Expose-Headers", "Retry-After");
      c.header("Vary", "Origin");
    }
  };
}
