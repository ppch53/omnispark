import { createBackup } from "../backup/backup.js";
import { enforceRateLimit } from "../lib/ratelimit.js";
import { Hono } from "hono";
import {
  CreateMemberAccessKeyRequestSchema,
  CreateInviteRequestSchema,
  MemberAccessKeyCreatedResponseSchema,
} from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { ApiException } from "../lib/errors.js";
import { parseJson } from "../lib/validate.js";
import { immediate } from "../db/database.js";
import { createUserSyncState } from "../db/migrations.js";
import { makeRequireAuth } from "../auth/middleware.js";
import { toUserView } from "../auth/views.js";
import { revokeDeviceSessionsTx, deviceIdsOfUser } from "../auth/tokens.js";
import { fanOutRevocation } from "../auth/routes.js";
import { hashAccessKey, randomId, randomSecret } from "../lib/crypto.js";
import { randomBytes } from "node:crypto";
import type { UserRow } from "../auth/rows.js";

const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function randomInviteCode(): string {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length];
  }
  return out;
}

export function createAdminRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

  app.use("*", requireAuth);
  app.use("*", async (c, next) => {
    if (c.var.auth.user.role !== "admin") throw new ApiException(403, "forbidden");
    await next();
  });

  app.get("/users", (c) => {
    const rows = deps.db.prepare("SELECT * FROM users ORDER BY created_at").all() as UserRow[];
    return c.json({ users: rows.map(toUserView) });
  });

  app.post("/members", async (c) => {
    const body = await parseJson(c, CreateMemberAccessKeyRequestSchema);
    const now = deps.clock.now();
    const accessKey = randomSecret("osk_");
    let user: UserRow;
    try {
      user = immediate(deps.db, () => {
        if (body.email) {
          const dupe = deps.db.prepare("SELECT 1 FROM users WHERE email = ?").get(body.email);
          if (dupe) throw new ApiException(409, "conflict");
        }
        const id = randomId();
        deps.db
          .prepare(
            `INSERT INTO users (id, email, display_name, avatar_url, role, is_bootstrap, access_key_hash, access_key_created_at, created_at)
             VALUES (?, ?, ?, NULL, 'member', 0, ?, ?, ?)`,
          )
          .run(
            id,
            body.email,
            body.displayName,
            hashAccessKey(deps.config.accessKeyPepper, accessKey),
            now,
            now,
          );
        createUserSyncState(deps.db, id);
        return deps.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow;
      });
    } catch (e) {
      if (!(e instanceof ApiException) && /UNIQUE constraint failed/.test(String((e as Error)?.message ?? e))) {
        throw new ApiException(409, "conflict");
      }
      throw e;
    }
    return c.json(
      MemberAccessKeyCreatedResponseSchema.parse({ user: toUserView(user), accessKeyOnce: accessKey }),
      201,
    );
  });

  app.post("/users/:id/access-key", (c) => {
    const target = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(c.req.param("id")) as
      | UserRow
      | undefined;
    if (!target) throw new ApiException(404, "not_found");
    const now = deps.clock.now();
    const accessKey = randomSecret("osk_");
    deps.db
      .prepare("UPDATE users SET access_key_hash = ?, access_key_created_at = ? WHERE id = ?")
      .run(hashAccessKey(deps.config.accessKeyPepper, accessKey), now, target.id);
    const fresh = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(target.id) as UserRow;
    return c.json(
      MemberAccessKeyCreatedResponseSchema.parse({ user: toUserView(fresh), accessKeyOnce: accessKey }),
    );
  });

  app.delete("/users/:id/access-key", (c) => {
    const target = deps.db.prepare("SELECT id FROM users WHERE id = ?").get(c.req.param("id"));
    if (!target) throw new ApiException(404, "not_found");
    deps.db
      .prepare("UPDATE users SET access_key_hash = NULL, access_key_created_at = NULL WHERE id = ?")
      .run(c.req.param("id"));
    return c.body(null, 204);
  });

  app.post("/users/:id/disable", (c) => {
    const auth = c.var.auth;
    const target = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(c.req.param("id")) as
      | UserRow
      | undefined;
    if (!target) throw new ApiException(404, "not_found");
    if (target.id === auth.user.id || target.is_bootstrap === 1) {
      throw new ApiException(403, "forbidden");
    }
    const now = deps.clock.now();
    let deviceIds: string[] = [];
    immediate(deps.db, () => {
      deps.db.prepare("UPDATE users SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL").run(now, target.id);
      deviceIds = deviceIdsOfUser(deps.db, target.id);
      revokeDeviceSessionsTx(deps.db, deps.clock, deviceIds, "account_disabled");
    });
    fanOutRevocation(deps, deviceIds, target.id);
    return c.body(null, 204);
  });

  app.post("/users/:id/enable", (c) => {
    const target = deps.db.prepare("SELECT id FROM users WHERE id = ?").get(c.req.param("id"));
    if (!target) throw new ApiException(404, "not_found");
    deps.db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(c.req.param("id"));
    return c.body(null, 204);
  });

  app.get("/invites", (c) => {
    const rows = deps.db.prepare("SELECT * FROM invites ORDER BY created_at DESC").all() as {
      id: string;
      code: string;
      note: string;
      max_uses: number;
      used_count: number;
      expires_at: number;
      revoked_at: number | null;
      created_at: number;
    }[];
    return c.json({
      invites: rows.map((r) => ({
        id: r.id,
        code: r.code,
        note: r.note,
        maxUses: r.max_uses,
        usedCount: r.used_count,
        expiresAt: r.expires_at,
        revokedAt: r.revoked_at,
        createdAt: r.created_at,
      })),
    });
  });

  app.post("/invites", async (c) => {
    const body = await parseJson(c, CreateInviteRequestSchema);
    const now = deps.clock.now();
    const id = randomId();
    const code = randomInviteCode();
    const expiresAt = now + body.expiresInHours * 3600 * 1000;
    deps.db
      .prepare(
        `INSERT INTO invites (id, code, note, max_uses, used_count, expires_at, created_by, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(id, code, body.note, body.maxUses, expiresAt, c.var.auth.user.id, now);
    return c.json(
      {
        id,
        code,
        note: body.note,
        maxUses: body.maxUses,
        usedCount: 0,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      },
      201,
    );
  });

  app.delete("/invites/:id", (c) => {
    const now = deps.clock.now();
    const result = deps.db
      .prepare("UPDATE invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now, c.req.param("id"));
    if (result.changes === 0) throw new ApiException(404, "not_found");
    return c.body(null, 204);
  });

  app.post("/backup/r2", async (c) => {
    if (!deps.objectStore) throw new ApiException(503, "storage_unavailable");
    enforceRateLimit(deps, "backup", "global", { limit: 1, windowMs: 5 * 60 * 1000 });
    const result = await createBackup(deps);
    return c.json(result);
  });

  return app;
}
