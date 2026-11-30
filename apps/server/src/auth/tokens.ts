import type { Db } from "../db/database.js";
import { createUserSyncState } from "../db/migrations.js";
import type { Clock } from "../clock.js";
import type { AppConfig } from "../config.js";
import { randomId, randomSecret, hashToken, b64url } from "../lib/crypto.js";
import { randomBytes } from "node:crypto";
import type { DeviceSessionRow, UserRow } from "./rows.js";

export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;
export const WS_TICKET_TTL_MS = 30 * 1000;

export interface IssuedSession {
  deviceId: string;
  sessionKind: "web" | "native";
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
}

export function createDeviceSession(
  db: Db,
  clock: Clock,
  config: AppConfig,
  opts: { userId: string; deviceName: string; platform: string },
): IssuedSession {
  const now = clock.now();
  const deviceId = randomId();
  const kind = opts.platform === "web" ? "web" : "native";
  db.prepare(
    "INSERT INTO device_sessions (id, user_id, kind, device_name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(deviceId, opts.userId, kind, opts.deviceName, opts.platform, now, now);
  const accessToken = randomSecret("osa_");
  const refreshToken = randomSecret("osr_");
  const accessExpiresAt = now + ACCESS_TOKEN_TTL_MS;
  db.prepare("INSERT INTO access_tokens (token_hash, device_id, expires_at) VALUES (?, ?, ?)").run(
    hashToken(config.jwtSecret, accessToken),
    deviceId,
    accessExpiresAt,
  );
  db.prepare(
    "INSERT INTO refresh_tokens (token_hash, device_id, status, created_at, expires_at) VALUES (?, ?, 'active', ?, ?)",
  ).run(hashToken(config.jwtSecret, refreshToken), deviceId, now, now + REFRESH_TOKEN_TTL_MS);
  return { deviceId, sessionKind: kind, accessToken, refreshToken, accessExpiresAt };
}

export type TokenValidation =
  | { ok: true; user: UserRow; device: DeviceSessionRow; accessExpiresAt: number }
  | { ok: false; reason: "invalid_token" | "expired" | "revoked" | "disabled" };

export function validateAccessToken(
  db: Db,
  clock: Clock,
  config: AppConfig,
  token: string,
): TokenValidation {
  const now = clock.now();
  const hash = hashToken(config.jwtSecret, token);
  const at = db.prepare("SELECT * FROM access_tokens WHERE token_hash = ?").get(hash) as
    | { token_hash: string; device_id: string; expires_at: number }
    | undefined;
  if (!at) return { ok: false, reason: "invalid_token" };
  if (at.expires_at <= now) return { ok: false, reason: "expired" };
  const device = db.prepare("SELECT * FROM device_sessions WHERE id = ?").get(at.device_id) as
    | DeviceSessionRow
    | undefined;
  if (!device) return { ok: false, reason: "invalid_token" };
  if (device.revoked_at != null) return { ok: false, reason: "revoked" };
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(device.user_id) as
    | UserRow
    | undefined;
  if (!user) return { ok: false, reason: "invalid_token" };
  if (user.disabled_at != null) return { ok: false, reason: "disabled" };
  if (now - device.last_seen_at > 60_000) {
    db.prepare("UPDATE device_sessions SET last_seen_at = ? WHERE id = ?").run(now, device.id);
  }
  return { ok: true, user, device, accessExpiresAt: at.expires_at };
}

export function sessionState(db: Db, deviceId: string, userId: string): "active" | "revoked" | "disabled" {
  const row = db
    .prepare(
      `SELECT d.revoked_at AS revoked_at, u.disabled_at AS disabled_at
       FROM device_sessions d JOIN users u ON u.id = d.user_id
       WHERE d.id = ? AND d.user_id = ?`,
    )
    .get(deviceId, userId) as { revoked_at: number | null; disabled_at: number | null } | undefined;
  if (!row) return "revoked";
  // disable revokes all sessions of the user; report the more specific cause
  if (row.disabled_at != null) return "disabled";
  if (row.revoked_at != null) return "revoked";
  return "active";
}

export type RefreshRotation =
  | { ok: true; accessToken: string; refreshToken: string; accessExpiresAt: number; device: DeviceSessionRow; user: UserRow }
  | { ok: false; error: "unauthorized" | "refresh_token_reused" | "account_disabled" };

/**
 * Rotate a refresh token inside an IMMEDIATE transaction (caller wraps).
 * Detects reuse and revokes the device session family (returns the deviceIds
 * to fan out after commit via `revokedDeviceIds`).
 */
export function rotateRefreshToken(
  db: Db,
  clock: Clock,
  config: AppConfig,
  token: string,
  opts: { requireKind?: "native" | "web" } = {},
): RefreshRotation & { revokedDeviceIds: string[] } {
  const now = clock.now();
  const hash = hashToken(config.jwtSecret, token);
  const rt = db.prepare("SELECT * FROM refresh_tokens WHERE token_hash = ?").get(hash) as
    | {
        token_hash: string;
        device_id: string;
        status: string;
        created_at: number;
        expires_at: number;
        consumed_at: number | null;
      }
    | undefined;
  if (!rt || rt.expires_at <= now) {
    return { ok: false, error: "unauthorized", revokedDeviceIds: [] };
  }
  const device = db.prepare("SELECT * FROM device_sessions WHERE id = ?").get(rt.device_id) as
    | DeviceSessionRow
    | undefined;
  if (!device) return { ok: false, error: "unauthorized", revokedDeviceIds: [] };
  if (rt.status === "consumed") {
    revokeDeviceSessionsTx(db, clock, [device.id], "refresh_reuse");
    return { ok: false, error: "refresh_token_reused", revokedDeviceIds: [device.id] };
  }
  if (device.revoked_at != null) return { ok: false, error: "unauthorized", revokedDeviceIds: [] };
  if (opts.requireKind && device.kind !== opts.requireKind) {
    return { ok: false, error: "unauthorized", revokedDeviceIds: [] };
  }
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(device.user_id) as
    | UserRow
    | undefined;
  if (!user) return { ok: false, error: "unauthorized", revokedDeviceIds: [] };
  if (user.disabled_at != null) return { ok: false, error: "account_disabled", revokedDeviceIds: [] };
  db.prepare("UPDATE refresh_tokens SET status = 'consumed', consumed_at = ? WHERE token_hash = ?").run(
    now,
    hash,
  );
  const accessToken = randomSecret("osa_");
  const refreshToken = randomSecret("osr_");
  const accessExpiresAt = now + ACCESS_TOKEN_TTL_MS;
  db.prepare("INSERT INTO access_tokens (token_hash, device_id, expires_at) VALUES (?, ?, ?)").run(
    hashToken(config.jwtSecret, accessToken),
    device.id,
    accessExpiresAt,
  );
  db.prepare(
    "INSERT INTO refresh_tokens (token_hash, device_id, status, created_at, expires_at) VALUES (?, ?, 'active', ?, ?)",
  ).run(hashToken(config.jwtSecret, refreshToken), device.id, now, now + REFRESH_TOKEN_TTL_MS);
  return { ok: true, accessToken, refreshToken, accessExpiresAt, device, user, revokedDeviceIds: [] };
}

/** Revoke sessions within the caller's transaction: tokens and tickets deleted. */
export function revokeDeviceSessionsTx(db: Db, clock: Clock, deviceIds: string[], reason: string): void {
  if (deviceIds.length === 0) return;
  const now = clock.now();
  const mark = db.prepare(
    "UPDATE device_sessions SET revoked_at = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL",
  );
  const delAt = db.prepare("DELETE FROM access_tokens WHERE device_id = ?");
  const delRt = db.prepare("DELETE FROM refresh_tokens WHERE device_id = ?");
  const delT = db.prepare("DELETE FROM ws_tickets WHERE device_id = ?");
  for (const id of deviceIds) {
    mark.run(now, reason, id);
    delAt.run(id);
    delRt.run(id);
    delT.run(id);
  }
}

export function deviceIdsOfUser(db: Db, userId: string): string[] {
  return (
    db.prepare("SELECT id FROM device_sessions WHERE user_id = ? AND revoked_at IS NULL").all(userId) as {
      id: string;
    }[]
  ).map((r) => r.id);
}

export function newCsrfToken(): string {
  return b64url(randomBytes(32));
}

export { createUserSyncState };
