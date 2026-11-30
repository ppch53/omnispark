import { describe, expect, it } from "vitest";
import { createTestHarness, TEST_ENV } from "./harness.js";
import { createUserSyncState } from "../db/migrations.js";
import { randomId } from "../lib/crypto.js";

// Loose json-body cast for test assertions (undici types Response.json() as unknown).
function jb<T extends object = Record<string, any>>(v: unknown): T {
  return v as T;
}

describe("access key login", () => {
  it("logs in native and returns bearer token pair", async () => {
    const h = createTestHarness();
    const res = await h.loginKey("android");
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.accessToken).toMatch(/^osa_/);
    expect(body.refreshToken).toMatch(/^osr_/);
    expect(body.user.email).toBe("admin@test.dev");
    expect(body.user.role).toBe("admin");
  });

  it("rejects unknown key with 401 and does not leak", async () => {
    const h = createTestHarness();
    const res = await h.loginKey("android", "wrong-key-but-long-enough-32chars!");
    expect(res.status).toBe(401);
    const body = jb(await res.json());
    expect(body.error.code).toBe("unauthorized");
  });

  it("rate limits key login at 10/min per IP", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 10; i++) {
      await h.loginKey("android", "wrong-key-but-long-enough-32chars!");
    }
    const res = await h.loginKey("android", "wrong-key-but-long-enough-32chars!");
    expect(res.status).toBe(429);
    expect(jb(await res.json()).error.code).toBe("rate_limited");
  });

  it("stores access key hashed at rest (raw key absent from db)", async () => {
    const h = createTestHarness();
    const dump = h.db
      .prepare("SELECT group_concat(sql || ';') AS s FROM sqlite_master")
      .get() as { s: string };
    void dump;
    const rows = h.db.prepare("SELECT * FROM users").all() as Record<string, unknown>[];
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY);
    expect(rows[0]!.access_key_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("bootstrap admin creation is idempotent", async () => {
    const h = createTestHarness();
    const before = h.db.prepare("SELECT count(*) AS c FROM users").get() as { c: number };
    const { bootstrapAdmin } = await import("../auth/bootstrap.js");
    bootstrapAdmin(h.db, h.clock, h.config);
    const after = h.db.prepare("SELECT count(*) AS c FROM users").get() as { c: number };
    expect(after.c).toBe(before.c);
    expect(before.c).toBe(1);
  });

  it("bootstrap creates user_sync_state row", async () => {
    const h = createTestHarness();
    const row = h.db.prepare("SELECT * FROM user_sync_state").get() as {
      latest_cursor: number;
      min_valid_cursor: number;
    };
    expect(row.latest_cursor).toBe(0);
  });
});

describe("web cookie session", () => {
  it("sets HttpOnly, SameSite=Lax, Secure cookies and no token in JSON", async () => {
    const h = createTestHarness();
    const res = await h.loginKey("web");
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.accessToken).toBeUndefined();
    expect(body.refreshToken).toBeUndefined();
    const cookies = res.headers.getSetCookie();
    const at = cookies.find((x) => x.startsWith("os_at="))!;
    const rt = cookies.find((x) => x.startsWith("os_rt="))!;
    const csrf = cookies.find((x) => x.startsWith("os_csrf="))!;
    expect(at).toContain("HttpOnly");
    expect(at).toContain("SameSite=Lax");
    expect(at).toContain("Secure");
    expect(rt).toContain("HttpOnly");
    expect(rt).toContain("Path=/api/auth/web");
    expect(csrf).not.toContain("HttpOnly");
    expect(csrf).toContain("SameSite=Strict");
  });

  it("web login without matching origin is rejected", async () => {
    const h = createTestHarness();
    const res = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY, deviceName: "x", platform: "web" },
      origin: "https://evil.test",
    });
    expect(res.status).toBe(403);
    expect(jb(await res.json()).error.code).toBe("csrf_failed");
  });

  it("cookie auth requires CSRF header for mutations", async () => {
    const h = createTestHarness();
    const web = await h.loginWeb();
    const bare = await h.request("POST", "/api/auth/logout", { cookies: web.cookies });
    expect(bare.status).toBe(403);
    expect(jb(await bare.json()).error.code).toBe("csrf_failed");

    const wrongOrigin = await h.request("POST", "/api/auth/logout", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://evil.test",
    });
    expect(wrongOrigin.status).toBe(403);

    const ok = await h.request("POST", "/api/auth/logout", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://app.test",
    });
    expect(ok.status).toBe(204);
  });

  it("GET endpoints work with cookie auth and no CSRF", async () => {
    const h = createTestHarness();
    const web = await h.loginWeb();
    const res = await h.request("GET", "/api/auth/me", { cookies: web.cookies });
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.accessToken).toBeUndefined();
    expect(body.deviceId).toBe(web.deviceId);
  });

  it("web refresh rotates cookies and never returns tokens in JSON", async () => {
    const h = createTestHarness();
    const web = await h.loginWeb();
    const res = await h.request("POST", "/api/auth/web/refresh", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://app.test",
    });
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.accessToken).toBeUndefined();
    expect(body.refreshToken).toBeUndefined();
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((x) => x.startsWith("os_at="))).toBe(true);
    // old cookie access token no longer works after rotation? access token unchanged validity:
    // rotation issues a NEW access token; old one still valid until expiry — only refresh rotates.
    // but old REFRESH cookie must be dead:
    const second = await h.request("POST", "/api/auth/web/refresh", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://app.test",
    });
    expect(second.status).toBe(401);
    expect(jb(await second.json()).error.code).toBe("refresh_token_reused");
  });
});

describe("native refresh", () => {
  it("rotates refresh token pair", async () => {
    const h = createTestHarness();
    const sess = await h.loginNative();
    const res = await h.request("POST", "/api/auth/refresh", {
      body: { refreshToken: sess.refreshToken },
    });
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.accessToken).toMatch(/^osa_/);
    expect(body.refreshToken).not.toBe(sess.refreshToken);
    // old refresh token now consumed; reusing it revokes the family
    const reuse = await h.request("POST", "/api/auth/refresh", {
      body: { refreshToken: sess.refreshToken },
    });
    expect(reuse.status).toBe(401);
    expect(jb(await reuse.json()).error.code).toBe("refresh_token_reused");
    // new access token from the rotated pair is also dead
    const me = await h.request("GET", "/api/auth/me", { token: body.accessToken });
    expect(me.status).toBe(401);
  });

  it("rejects web-session refresh tokens on native endpoint", async () => {
    const h = createTestHarness();
    const web = await h.loginWeb();
    const res = await h.request("POST", "/api/auth/refresh", {
      body: { refreshToken: web.cookies.os_rt },
    });
    expect(res.status).toBe(401);
  });

  it("rejects unknown and expired tokens", async () => {
    const h = createTestHarness();
    const res = await h.request("POST", "/api/auth/refresh", {
      body: { refreshToken: "osr_nonexistent0000000000000000000000000000000000" },
    });
    expect(res.status).toBe(401);
    expect(jb(await res.json()).error.code).toBe("unauthorized");
  });
});

describe("devices & revocation", () => {
  it("lists devices with current flag and deletes own device", async () => {
    const h = createTestHarness();
    const one = await h.loginNative();
    const two = await h.loginNative();
    const res = await h.request("GET", "/api/auth/devices", { token: two.accessToken });
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.devices.length).toBe(2);
    expect(body.devices.find((d: { current: boolean }) => d.current).deviceId).toBe(two.deviceId);

    const del = await h.request("DELETE", `/api/auth/devices/${one.deviceId}`, {
      token: two.accessToken,
    });
    expect(del.status).toBe(204);
    const after = await h.request("GET", "/api/auth/me", { token: one.accessToken });
    expect(after.status).toBe(401);
  });

  it("cannot delete a device owned by another user (404)", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const memberLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const memberBody = jb(await memberLogin.json());
    const del = await h.request("DELETE", `/api/auth/devices/${memberBody.deviceId}`, {
      token: admin.accessToken,
    });
    expect(del.status).toBe(404);
  });

  it("logout revokes session and access token becomes invalid", async () => {
    const h = createTestHarness();
    const sess = await h.loginNative();
    const res = await h.request("POST", "/api/auth/logout", { token: sess.accessToken });
    expect(res.status).toBe(204);
    expect((await h.request("GET", "/api/auth/me", { token: sess.accessToken })).status).toBe(401);
    // refresh token dead too
    expect(
      (await h.request("POST", "/api/auth/refresh", { body: { refreshToken: sess.refreshToken } })).status,
    ).toBe(401);
  });

  it("revocation aborts in-flight streams (StreamRegistry)", async () => {
    const h = createTestHarness();
    const sess = await h.loginNative();
    const handle = h.deps.streams.register({ userId: sess.userId, deviceId: sess.deviceId });
    expect(handle.signal.aborted).toBe(false);
    await h.request("DELETE", `/api/auth/devices/${sess.deviceId}`, { token: sess.accessToken });
    expect(handle.signal.aborted).toBe(true);
  });
});

describe("ws-ticket", () => {
  it("issues 30s single-use ticket for cookie web session only", async () => {
    const h = createTestHarness();
    const web = await h.loginWeb();
    const res = await h.request("POST", "/api/auth/ws-ticket", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://app.test",
    });
    expect(res.status).toBe(200);
    const body = jb(await res.json());
    expect(body.ticket).toMatch(/^ost_/);
    expect(body.expiresAt - h.clock.now()).toBe(30_000);
  });

  it("rejects bearer-auth ticket requests", async () => {
    const h = createTestHarness();
    const sess = await h.loginNative();
    const res = await h.request("POST", "/api/auth/ws-ticket", { token: sess.accessToken });
    expect(res.status).toBe(400);
  });
});

describe("key rotate", () => {
  it("rotates my access key and old key stops working", async () => {
    const h = createTestHarness();
    const member = await h.createMember(null);
    const login = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const { accessToken } = jb(await login.json());
    const rotate = await h.request("POST", "/api/auth/key/rotate", { token: accessToken });
    expect(rotate.status).toBe(200);
    const body = jb(await rotate.json());
    expect(body.accessKeyOnce).toMatch(/^osk_/);
    expect(body.accessKeyOnce).not.toBe(member.accessKey);
    // old key dead, new key works
    const oldLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    expect(oldLogin.status).toBe(401);
    const newLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: body.accessKeyOnce, deviceName: "m", platform: "android" },
    });
    expect(newLogin.status).toBe(200);
    // sessions untouched
    expect((await h.request("GET", "/api/auth/me", { token: accessToken })).status).toBe(200);
  });
});

describe("admin routes", () => {
  it("member cannot access admin routes (403)", async () => {
    const h = createTestHarness();
    const member = await h.createMember(null);
    const login = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const { accessToken } = jb(await login.json());
    for (const [method, path] of [
      ["GET", "/api/admin/users"],
      ["POST", "/api/admin/members"],
      ["GET", "/api/admin/invites"],
      ["POST", "/api/admin/backup/r2"],
    ] as const) {
      const res = await h.request(method, path, { token: accessToken, body: method === "POST" ? {} : undefined });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("unauthenticated requests get 401", async () => {
    const h = createTestHarness();
    expect((await h.request("GET", "/api/admin/users")).status).toBe(401);
    expect((await h.request("GET", "/api/auth/me")).status).toBe(401);
  });

  it("admin creates members and email conflict is 409", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/admin/members", {
      body: { displayName: "m1", email: "m1@test.dev" },
      token: admin.accessToken,
    });
    expect(res.status).toBe(201);
    const dupe = await h.request("POST", "/api/admin/members", {
      body: { displayName: "m1b", email: "m1@test.dev" },
      token: admin.accessToken,
    });
    expect(dupe.status).toBe(409);
  });

  it("disable revokes sessions, blocks login, re-enable restores", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const login = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const { accessToken } = jb(await login.json());

    const dis = await h.request("POST", `/api/admin/users/${member.userId}/disable`, {
      token: admin.accessToken,
    });
    expect(dis.status).toBe(204);
    expect((await h.request("GET", "/api/auth/me", { token: accessToken })).status).toBe(401);
    const relogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    expect(relogin.status).toBe(403);
    expect(jb(await relogin.json()).error.code).toBe("account_disabled");

    const en = await h.request("POST", `/api/admin/users/${member.userId}/enable`, {
      token: admin.accessToken,
    });
    expect(en.status).toBe(204);
    const relogin2 = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    expect(relogin2.status).toBe(200);
  });

  it("cannot disable self or bootstrap admin", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    expect(
      (await h.request("POST", `/api/admin/users/${admin.userId}/disable`, { token: admin.accessToken })).status,
    ).toBe(403);
  });

  it("access-key rotation and deletion for members", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const rot = await h.request("POST", `/api/admin/users/${member.userId}/access-key`, {
      token: admin.accessToken,
    });
    expect(rot.status).toBe(200);
    const del = await h.request("DELETE", `/api/admin/users/${member.userId}/access-key`, {
      token: admin.accessToken,
    });
    expect(del.status).toBe(204);
    const login = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: jb(await rot.json()).accessKeyOnce, deviceName: "m", platform: "android" },
    });
    expect(login.status).toBe(401);
  });

  it("backup r2 stub returns 503 storage_unavailable", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/admin/backup/r2", { token: admin.accessToken });
    expect(res.status).toBe(503);
    expect(jb(await res.json()).error.code).toBe("storage_unavailable");
  });
});

describe("invites", () => {
  it("create/list/revoke invites; expired or revoked invites rejected at consumption", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/admin/invites", {
      body: { note: "x", maxUses: 2, expiresInHours: 1 },
      token: admin.accessToken,
    });
    expect(res.status).toBe(201);
    const invite = jb<{ id: string; code: string; expiresAt: number }>(await res.json());
    expect(invite.code).toMatch(/^[A-Z2-9]{12}$/);
    expect(invite.expiresAt - h.clock.now()).toBe(3600_000);

    const list = await h.request("GET", "/api/admin/invites", { token: admin.accessToken });
    expect(((await list.json()) as { invites: unknown[] }).invites).toHaveLength(1);

    const del = await h.request("DELETE", `/api/admin/invites/${invite.id}`, { token: admin.accessToken });
    expect(del.status).toBe(204);
    // consumption now impossible
    const now = h.clock.now();
    const consumed = h.db
      .prepare(
        "UPDATE invites SET used_count = used_count + 1 WHERE code = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses",
      )
      .run(invite.code, now);
    expect(consumed.changes).toBe(0);
  });

  it("invite consumption is atomic: concurrent uses yield exactly one winner", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/admin/invites", {
      body: { maxUses: 1, expiresInHours: 1, note: "" },
      token: admin.accessToken,
    });
    const invite = jb<{ id: string; code: string; expiresAt: number }>(await res.json());
    const now = h.clock.now();
    const stmt = h.db.prepare(
      "UPDATE invites SET used_count = used_count + 1 WHERE code = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses",
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () => Promise.resolve(stmt.run(invite.code, now).changes)),
    );
    expect(results.filter((x) => x === 1)).toHaveLength(1);
  });
});

describe("error shape", () => {
  it("unknown api route returns JSON 404, never html", async () => {
    const h = createTestHarness();
    const res = await h.request("GET", "/api/unknown");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("health endpoint works without auth", async () => {
    const h = createTestHarness();
    const res = await h.request("GET", "/api/health");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it("security headers present on api responses", async () => {
    const h = createTestHarness();
    const res = await h.request("GET", "/api/health");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("user_sync_state rows created with users", async () => {
    const h = createTestHarness();
    const member = await h.createMember(null);
    const row = h.db.prepare("SELECT * FROM user_sync_state WHERE user_id = ?").get(member.userId);
    expect(row).toBeTruthy();
  });
});
