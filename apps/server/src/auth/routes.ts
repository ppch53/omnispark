import { enforceRateLimit } from "../lib/ratelimit.js";
import { Hono } from "hono";
import {
  AccessKeyLoginRequestSchema,
  NativeRefreshTokenRequestSchema,
  WsTicketResponseSchema,
  MemberAccessKeyCreatedResponseSchema,
} from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { ApiException } from "../lib/errors.js";
import { parseJson } from "../lib/validate.js";
import { immediate } from "../db/database.js";
import {
  createDeviceSession,
  rotateRefreshToken,
  revokeDeviceSessionsTx,
  newCsrfToken,
  WS_TICKET_TTL_MS,
} from "./tokens.js";
import { toUserView } from "./views.js";
import { applySessionCookies, applyClearSessionCookies } from "./cookies.js";
import { makeRequireAuth } from "./middleware.js";
import { hashAccessKey, hashToken, randomSecret } from "../lib/crypto.js";
import { clientIp } from "../lib/client-ip.js";
import { readCookie, originMatchesPublic, csrfCheck } from "../lib/http-security.js";
import type { UserRow } from "./rows.js";

export function fanOutRevocation(deps: AppDeps, deviceIds: string[], userId?: string): void {
  deps.hub.closeDevices(deviceIds, 4003);
  deps.streams.abortDevices(deviceIds);
  if (userId) deps.streams.abortUser(userId);
}

export function createAuthRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

  // POST /api/auth/key/login
  app.post("/key/login", async (c) => {
    const ip = clientIp(c, deps.config.trustProxy) ?? "unknown";
    enforceRateLimit(deps, "key_login", ip, { limit: 10, windowMs: 60_000 });
    const body = await parseJson(c, AccessKeyLoginRequestSchema);
    if (body.platform === "web" && !originMatchesPublic(c, deps.config)) {
      throw new ApiException(403, "csrf_failed");
    }
    const hash = hashAccessKey(deps.config.accessKeyPepper, body.accessKey);
    const user = deps.db.prepare("SELECT * FROM users WHERE access_key_hash = ?").get(hash) as
      | UserRow
      | undefined;
    if (!user) throw new ApiException(401, "unauthorized");
    if (user.disabled_at != null) throw new ApiException(403, "account_disabled");
    const session = immediate(deps.db, () =>
      createDeviceSession(deps.db, deps.clock, deps.config, {
        userId: user.id,
        deviceName: body.deviceName,
        platform: body.platform,
      }),
    );
    if (body.platform === "web") {
      applySessionCookies(c, deps.config, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        csrfToken: newCsrfToken(),
      });
      return c.json({
        expiresAt: session.accessExpiresAt,
        deviceId: session.deviceId,
        user: toUserView(user),
      });
    }
    return c.json({
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresAt: session.accessExpiresAt,
      deviceId: session.deviceId,
      user: toUserView(user),
    });
  });

  // POST /api/auth/refresh (native)
  app.post("/refresh", async (c) => {
    const body = await parseJson(c, NativeRefreshTokenRequestSchema);
    let reusedDeviceIds: string[] = [];
    const result = immediate(deps.db, () => {
      const r = rotateRefreshToken(deps.db, deps.clock, deps.config, body.refreshToken, {
        requireKind: "native",
      });
      reusedDeviceIds = r.revokedDeviceIds;
      return r;
    });
    if (reusedDeviceIds.length > 0) fanOutRevocation(deps, reusedDeviceIds);
    if (!result.ok) {
      if (result.error === "account_disabled") throw new ApiException(403, "account_disabled");
      if (result.error === "refresh_token_reused") throw new ApiException(401, "refresh_token_reused");
      throw new ApiException(401, "unauthorized");
    }
    return c.json({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresAt: result.accessExpiresAt,
      deviceId: result.device.id,
      user: toUserView(result.user),
    });
  });

  // POST /api/auth/web/refresh (cookie based)
  app.post("/web/refresh", async (c) => {
    if (!originMatchesPublic(c, deps.config)) throw new ApiException(403, "csrf_failed");
    if (!csrfCheck(c, deps.config)) {
      throw new ApiException(403, "csrf_failed");
    }
    const rt = readCookie(c, "os_rt");
    if (!rt) throw new ApiException(401, "unauthorized");
    let reusedDeviceIds: string[] = [];
    const result = immediate(deps.db, () => {
      const r = rotateRefreshToken(deps.db, deps.clock, deps.config, rt, { requireKind: "web" });
      reusedDeviceIds = r.revokedDeviceIds;
      return r;
    });
    if (!result.ok) {
      applyClearSessionCookies(c, deps.config);
      if (reusedDeviceIds.length > 0) fanOutRevocation(deps, reusedDeviceIds);
      if (result.error === "account_disabled") throw new ApiException(403, "account_disabled");
      if (result.error === "refresh_token_reused") throw new ApiException(401, "refresh_token_reused");
      throw new ApiException(401, "unauthorized");
    }
    applySessionCookies(c, deps.config, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      csrfToken: newCsrfToken(),
    });
    return c.json({
      expiresAt: result.accessExpiresAt,
      deviceId: result.device.id,
      user: toUserView(result.user),
    });
  });

  // GET /api/auth/me
  app.get("/me", requireAuth, (c) => {
    const auth = c.var.auth;
    return c.json({
      expiresAt: auth.accessExpiresAt,
      deviceId: auth.deviceId,
      user: toUserView(auth.user),
    });
  });

  // POST /api/auth/logout
  app.post("/logout", requireAuth, (c) => {
    const auth = c.var.auth;
    immediate(deps.db, () => {
      revokeDeviceSessionsTx(deps.db, deps.clock, [auth.deviceId], "logout");
    });
    fanOutRevocation(deps, [auth.deviceId]);
    applyClearSessionCookies(c, deps.config);
    return c.body(null, 204);
  });

  // GET /api/auth/devices
  app.get("/devices", requireAuth, (c) => {
    const auth = c.var.auth;
    const rows = deps.db
      .prepare(
        "SELECT * FROM device_sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at",
      )
      .all(auth.user.id) as {
      id: string;
      device_name: string;
      platform: string;
      created_at: number;
      last_seen_at: number;
    }[];
    return c.json({
      devices: rows.map((r) => ({
        deviceId: r.id,
        deviceName: r.device_name,
        platform: r.platform,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        current: r.id === auth.deviceId,
      })),
    });
  });

  // DELETE /api/auth/devices/:deviceId
  app.delete("/devices/:deviceId", requireAuth, (c) => {
    const auth = c.var.auth;
    const deviceId = c.req.param("deviceId");
    const row = deps.db
      .prepare("SELECT id FROM device_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .get(deviceId, auth.user.id);
    if (!row) throw new ApiException(404, "not_found");
    immediate(deps.db, () => {
      revokeDeviceSessionsTx(deps.db, deps.clock, [deviceId], "revoked_by_user");
    });
    fanOutRevocation(deps, [deviceId]);
    return c.body(null, 204);
  });

  // POST /api/auth/ws-ticket
  app.post("/ws-ticket", requireAuth, (c) => {
    const auth = c.var.auth;
    if (auth.via !== "cookie" || auth.sessionKind !== "web") {
      throw new ApiException(400, "invalid_request");
    }
    const now = deps.clock.now();
    const ticket = randomSecret("ost_");
    const expiresAt = now + WS_TICKET_TTL_MS;
    deps.db.prepare("INSERT INTO ws_tickets (ticket_hash, device_id, expires_at) VALUES (?, ?, ?)").run(
      hashToken(deps.config.jwtSecret, ticket),
      auth.deviceId,
      expiresAt,
    );
    return c.json(WsTicketResponseSchema.parse({ ticket, expiresAt }));
  });

  // POST /api/auth/key/rotate
  app.post("/key/rotate", requireAuth, (c) => {
    const auth = c.var.auth;
    const now = deps.clock.now();
    const newKey = randomSecret("osk_");
    deps.db
      .prepare("UPDATE users SET access_key_hash = ?, access_key_created_at = ? WHERE id = ?")
      .run(hashAccessKey(deps.config.accessKeyPepper, newKey), now, auth.user.id);
    const fresh = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(auth.user.id) as UserRow;
    return c.json(
      MemberAccessKeyCreatedResponseSchema.parse({
        user: toUserView(fresh),
        accessKeyOnce: newKey,
      }),
    );
  });

  return app;
}
