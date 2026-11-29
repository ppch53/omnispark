import type { Context } from "hono";
import type { AppConfig } from "../config.js";
import { serializeCookie, setCookieHeader } from "../lib/http-security.js";

export function sessionCookies(
  config: AppConfig,
  tokens: { accessToken: string; refreshToken: string; csrfToken: string },
): string[] {
  const secure = config.cookieSecure;
  return [
    serializeCookie("os_at", tokens.accessToken, {
      path: "/",
      maxAge: 900,
      httpOnly: true,
      sameSite: "Lax",
      secure,
    }),
    serializeCookie("os_rt", tokens.refreshToken, {
      path: "/api/auth/web",
      maxAge: 30 * 24 * 3600,
      httpOnly: true,
      sameSite: "Lax",
      secure,
    }),
    serializeCookie("os_csrf", tokens.csrfToken, {
      path: "/",
      maxAge: 30 * 24 * 3600,
      httpOnly: false,
      sameSite: "Strict",
      secure,
    }),
  ];
}

export function clearSessionCookies(config: AppConfig): string[] {
  const secure = config.cookieSecure;
  return [
    serializeCookie("os_at", "", { path: "/", maxAge: 0, httpOnly: true, sameSite: "Lax", secure }),
    serializeCookie("os_rt", "", {
      path: "/api/auth/web",
      maxAge: 0,
      httpOnly: true,
      sameSite: "Lax",
      secure,
    }),
    serializeCookie("os_csrf", "", {
      path: "/",
      maxAge: 0,
      httpOnly: false,
      sameSite: "Strict",
      secure,
    }),
  ];
}

export function applySessionCookies(
  c: Context,
  config: AppConfig,
  tokens: { accessToken: string; refreshToken: string; csrfToken: string },
): void {
  setCookieHeader(c, sessionCookies(config, tokens));
}

export function applyClearSessionCookies(c: Context, config: AppConfig): void {
  setCookieHeader(c, clearSessionCookies(config));
}
