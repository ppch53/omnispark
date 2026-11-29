import { enforceRateLimit } from "../lib/ratelimit.js";
import { Hono } from "hono";
import {
  DeviceCodeStartRequestSchema,
  DeviceCodePreviewRequestSchema,
  DeviceCodeDecisionRequestSchema,
  DeviceCodePollRequestSchema,
  DEVICE_CODE_TTL_MS,
} from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { ApiException } from "../lib/errors.js";
import { parseJson } from "../lib/validate.js";
import { immediate } from "../db/database.js";
import { makeRequireAuth } from "./middleware.js";
import { createDeviceSession } from "./tokens.js";
import { toUserView } from "./views.js";
import { hashToken, randomSecret, randomId } from "../lib/crypto.js";
import { randomBytes } from "node:crypto";
import { clientIp, ipHint } from "../lib/client-ip.js";
import type { UserRow } from "./rows.js";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const POLL_INTERVAL_MS = 5000;

function randomUserCode(): string {
  const bytes = randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return out;
}

interface PairingRow {
  id: string;
  device_code_hash: string;
  user_code: string;
  device_name: string;
  platform: string;
  requested_ip: string | null;
  status: "pending" | "approved" | "denied" | "consumed";
  approved_by_user_id: string | null;
  created_at: number;
  expires_at: number;
  last_poll_at: number | null;
  decided_at: number | null;
  consumed_at: number | null;
}

export function createDeviceRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

  // POST /api/auth/device/start (unauth)
  app.post("/device/start", async (c) => {
    const ip = clientIp(c, deps.config.trustProxy) ?? "unknown";
    enforceRateLimit(deps, "device_start", ip, { limit: 10, windowMs: 3600_000 });
    const body = await parseJson(c, DeviceCodeStartRequestSchema);
    if (body.platform === "web") throw new ApiException(400, "invalid_request", { details: { reason: "web_pairing_start_unsupported" } });
    const now = deps.clock.now();
    // userCode must be unique among pending unexpired rows
    let userCode = "";
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = randomUserCode();
      const clash = deps.db
        .prepare(
          "SELECT 1 FROM device_pairings WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
        )
        .get(candidate, now);
      if (!clash) {
        userCode = candidate;
        break;
      }
    }
    if (!userCode) throw new ApiException(500, "internal");
    const deviceCode = randomSecret("osd_");
    const expiresAt = now + DEVICE_CODE_TTL_MS;
    deps.db
      .prepare(
        `INSERT INTO device_pairings (id, device_code_hash, user_code, device_name, platform, requested_ip, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        randomId(),
        hashToken(deps.config.jwtSecret, deviceCode),
        userCode,
        body.deviceName,
        body.platform,
        clientIp(c, deps.config.trustProxy),
        now,
        expiresAt,
      );
    return c.json({ deviceCode, userCode, expiresAt, pollIntervalMs: POLL_INTERVAL_MS });
  });

  // POST /api/auth/device/preview (auth)
  app.post("/device/preview", requireAuth, async (c) => {
    const auth = c.var.auth;
    const ip = clientIp(c, deps.config.trustProxy) ?? "unknown";
    enforceRateLimit(deps, "device_preview", auth.user.id, { limit: 10, windowMs: 60_000 });
    enforceRateLimit(deps, "device_preview_ip", ip, { limit: 10, windowMs: 60_000 });
    const body = await parseJson(c, DeviceCodePreviewRequestSchema);
    const now = deps.clock.now();
    const row = deps.db
      .prepare(
        "SELECT * FROM device_pairings WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
      )
      .get(body.userCode, now) as PairingRow | undefined;
    if (!row) throw new ApiException(404, "not_found");
    return c.json({
      userCode: row.user_code,
      deviceName: row.device_name,
      platform: row.platform,
      requestedIpHint: ipHint(row.requested_ip),
      requestedAt: row.created_at,
      expiresAt: row.expires_at,
    });
  });

  // POST /api/auth/device/decision (auth)
  app.post("/device/decision", requireAuth, async (c) => {
    const auth = c.var.auth;
    enforceRateLimit(deps, "device_decision", auth.user.id, { limit: 5, windowMs: 60_000 });
    const body = await parseJson(c, DeviceCodeDecisionRequestSchema);
    const now = deps.clock.now();
    const newStatus = body.decision === "approve" ? "approved" : "denied";
    const result = deps.db
      .prepare(
        `UPDATE device_pairings SET status = ?, approved_by_user_id = ?, decided_at = ?
         WHERE user_code = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(newStatus, auth.user.id, now, body.userCode, now);
    if (result.changes === 0) throw new ApiException(404, "not_found");
    return c.json({ status: newStatus });
  });

  // POST /api/auth/device/poll (unauth)
  app.post("/device/poll", async (c) => {
    const body = await parseJson(c, DeviceCodePollRequestSchema);
    const now = deps.clock.now();
    const hash = hashToken(deps.config.jwtSecret, body.deviceCode);
    const row = deps.db.prepare("SELECT * FROM device_pairings WHERE device_code_hash = ?").get(hash) as
      | PairingRow
      | undefined;
    if (!row) throw new ApiException(404, "not_found");
    if (row.last_poll_at != null && now - row.last_poll_at < POLL_INTERVAL_MS - 500) {
      const retryAfterSec = Math.max(1, Math.ceil((row.last_poll_at + POLL_INTERVAL_MS - now) / 1000));
      throw new ApiException(429, "rate_limited", { retryable: true, retryAfterSec });
    }
    return immediate(deps.db, () => {
      deps.db.prepare("UPDATE device_pairings SET last_poll_at = ? WHERE id = ?").run(now, row.id);
      if (row.status === "denied") return c.json({ status: "denied" as const });
      if (row.status === "consumed") return c.json({ status: "consumed" as const });
      if (now >= row.expires_at) return c.json({ status: "expired" as const });
      if (row.status === "pending") {
        return c.json({ status: "pending" as const, retryAfterMs: POLL_INTERVAL_MS });
      }
      // approved: atomically claim
      const claim = deps.db
        .prepare("UPDATE device_pairings SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved'")
        .run(now, row.id);
      if (claim.changes !== 1) return c.json({ status: "consumed" as const });
      const approver = row.approved_by_user_id
        ? (deps.db.prepare("SELECT * FROM users WHERE id = ?").get(row.approved_by_user_id) as
            | UserRow
            | undefined)
        : undefined;
      if (!approver || approver.disabled_at != null) {
        return c.json({ status: "consumed" as const });
      }
      const session = createDeviceSession(deps.db, deps.clock, deps.config, {
        userId: approver.id,
        deviceName: row.device_name,
        platform: row.platform,
      });
      return c.json({
        status: "approved" as const,
        auth: {
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          expiresAt: session.accessExpiresAt,
          deviceId: session.deviceId,
          user: toUserView(approver),
        },
      });
    });
  });

  return app;
}
