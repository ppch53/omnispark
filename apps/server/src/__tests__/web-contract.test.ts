import { describe, it, expect, beforeAll, afterAll } from "vitest";
import WebSocket from "ws";
import { createTestHarness, type TestHarness } from "./harness.js";
import { getMeta } from "../db/migrations.js";

const ORIGIN = "https://app.test";
const BAD_ORIGIN = "https://evil.test";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

interface CookieEntry {
  value: string;
  path: string;
}

/** tiny cookie jar honoring Path (os_rt is /api/auth/web) and Max-Age=0 deletion */
class CookieJar {
  private cookies = new Map<string, CookieEntry>();

  absorb(res: Response): void {
    for (const header of res.headers.getSetCookie?.() ?? []) {
      const parts = header.split(";").map((p) => p.trim());
      const [nameValue, ...attrs] = parts;
      const eq = nameValue!.indexOf("=");
      const name = nameValue!.slice(0, eq);
      const value = nameValue!.slice(eq + 1);
      let path = "/";
      let maxAge: number | null = null;
      for (const attr of attrs) {
        const [k, v] = attr.split("=").map((s) => s.trim());
        if (k!.toLowerCase() === "path") path = v!;
        if (k!.toLowerCase() === "max-age") maxAge = Number(v);
      }
      if (maxAge === 0) this.cookies.delete(name);
      else this.cookies.set(name, { value, path });
    }
  }

  header(urlPath: string): string {
    const out: string[] = [];
    for (const [name, entry] of this.cookies) {
      if (urlPath.startsWith(entry.path)) out.push(`${name}=${entry.value}`);
    }
    return out.join("; ");
  }

  get(name: string): string | undefined {
    return this.cookies.get(name)?.value;
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }
}

const MODELS = [{ id: "gpt-4o", label: "GPT-4o" }];

function upsertBody(overrides: Record<string, unknown> = {}) {
  return {
    name: "My OpenAI",
    kind: "openai_compatible",
    routeMode: "vps_proxy",
    baseUrl: "https://api.upstream.test/v1",
    apiKey: "sk-test-secret-key-1234567890abcd",
    models: MODELS,
    sharedWithMembers: false,
    sharedModelIds: [],
    ...overrides,
  };
}

describe("web contract end-to-end", () => {
  let h: TestHarness;
  let base: string;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    h = createTestHarness();
    const started = await h.startServer();
    base = `http://127.0.0.1:${started.port}`;
    closeServer = started.close;
  });

  afterAll(async () => {
    await closeServer();
  });

  async function api(
    method: string,
    path: string,
    opts: { jar?: CookieJar; body?: unknown; csrf?: string | null; origin?: string | null; token?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
    if (opts.csrf) headers["x-csrf-token"] = opts.csrf;
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.jar) {
      const cookieHeader = opts.jar.header(path);
      if (cookieHeader) headers.cookie = cookieHeader;
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (opts.jar) opts.jar.absorb(res);
    return res;
  }

  async function webLogin(): Promise<CookieJar> {
    h.clock.advance(61_000); // key/login is limited to 10/min per IP; the FakeClock never ticks otherwise
    const jar = new CookieJar();
    const res = await api("POST", "/api/auth/key/login", {
      jar,
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "web-test", platform: "web" },
    });
    expect(res.status).toBe(200);
    return jar;
  }

  function csrfOf(jar: CookieJar): string {
    return jar.get("os_csrf")!;
  }

  it("a) web login: no tokens in body, exact cookie attributes; wrong Origin → 403", async () => {
    const jar = new CookieJar();
    const res = await api("POST", "/api/auth/key/login", {
      jar,
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "web-test", platform: "web" },
    });
    expect(res.status).toBe(200);
    const body = jb<Record<string, unknown>>()(await res.json());
    expect(body.expiresAt).toBeTypeOf("number");
    expect(body.deviceId).toBeTypeOf("string");
    expect(body.user).toBeTypeOf("object");
    expect(body).not.toHaveProperty("accessToken");
    expect(body).not.toHaveProperty("refreshToken");

    const setCookies = res.headers.getSetCookie();
    const byName = new Map(setCookies.map((sc) => [sc.split("=")[0]!, sc]));
    const at = byName.get("os_at")!;
    expect(at).toContain("HttpOnly");
    expect(at).toContain("SameSite=Lax");
    expect(at).toContain("Path=/");
    expect(at).toContain("Max-Age=900");
    const rt = byName.get("os_rt")!;
    expect(rt).toContain("HttpOnly");
    expect(rt).toContain("SameSite=Lax");
    expect(rt).toContain("Path=/api/auth/web");
    expect(rt).toContain(`Max-Age=${30 * 24 * 3600}`);
    const csrf = byName.get("os_csrf")!;
    expect(csrf).not.toContain("HttpOnly");
    expect(csrf).toContain("SameSite=Strict");
    expect(csrf).toContain("Path=/");

    const bad = await api("POST", "/api/auth/key/login", {
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "web-test", platform: "web" },
      origin: BAD_ORIGIN,
    });
    expect(bad.status).toBe(403);
    expect(jb<{ error: { code: string } }>()(await bad.json()).error.code).toBe("csrf_failed");
  });

  it("b) GET /api/auth/me with cookies and no CSRF header → 200", async () => {
    const jar = await webLogin();
    const res = await api("GET", "/api/auth/me", { jar });
    expect(res.status).toBe(200);
  });

  it("c) CSRF matrix for mutating cookie routes", async () => {
    const jar = await webLogin();
    const csrf = csrfOf(jar);
    // arrange: a provider to edit/delete, a member, a pending pairing
    const prov = await api("POST", "/api/providers", { jar, csrf, body: upsertBody() });
    expect(prov.status).toBe(201);
    const providerId = jb<{ id: string }>()(await prov.json()).id;
    const memberRes = await api("POST", "/api/admin/members", { jar, csrf, body: { displayName: "M1" } });
    expect(memberRes.status).toBe(201);
    const memberId = jb<{ user: { id: string } }>()(await memberRes.json()).user.id;
    const pairing = await api("POST", "/api/auth/device/start", {
      origin: null,
      body: { deviceName: "native-dev", platform: "android" },
    });
    const userCode = jb<{ userCode: string }>()(await pairing.json()).userCode;
    const epoch = getMeta(h.db, "sync_epoch")!;
    const pushBody = {
      syncEpoch: epoch,
      lastSyncedCursor: 0,
      idempotencyKey: "csrf-matrix-key-0000001",
      conversations: [],
      messages: [],
      preferences: null,
    };

    // [path, body, expected success status] — order matters: destructive ops last
    const matrix: [string, string, unknown, number][] = [
      ["POST", "/api/auth/ws-ticket", undefined, 200],
      ["POST", "/api/sync/push", pushBody, 200],
      ["POST", "/api/providers", upsertBody({ name: "second" }), 201],
      ["PUT", `/api/providers/${providerId}`, upsertBody({ name: "renamed" }), 200],
      ["POST", "/api/admin/members", { displayName: "M2" }, 201],
      ["POST", `/api/admin/users/${memberId}/access-key`, undefined, 200],
      ["POST", `/api/admin/users/${memberId}/disable`, undefined, 204],
      ["POST", `/api/admin/users/${memberId}/enable`, undefined, 204],
      ["POST", "/api/auth/device/preview", { userCode }, 200],
      ["POST", "/api/auth/device/decision", { userCode, decision: "deny" }, 200],
      ["POST", "/api/auth/web/refresh", undefined, 200],
      ["DELETE", `/api/providers/${providerId}`, undefined, 204],
    ];

    for (const [method, path, body, successStatus] of matrix) {
      const label = `${method} ${path}`;
      // (i) no CSRF header → 403
      const noCsrf = await api(method, path, { jar, body });
      expect(noCsrf.status, `${label} no-header`).toBe(403);
      expect(jb<{ error: { code: string } }>()(await noCsrf.json()).error.code, label).toBe("csrf_failed");
      // (ii) legacy header → 403
      const legacy = await api(method, path, { jar, body, headers: { "x-omnispark-csrf": "1" } });
      expect(legacy.status, `${label} legacy`).toBe(403);
      // (iii) correct CSRF but wrong Origin → 403
      const wrongOrigin = await api(method, path, { jar, body, csrf: csrfOf(jar), origin: BAD_ORIGIN });
      expect(wrongOrigin.status, `${label} wrong-origin`).toBe(403);
      // (iv) correct header + Origin → success
      const good = await api(method, path, { jar, body, csrf: csrfOf(jar) });
      expect(good.status, `${label} correct`).toBe(successStatus);
    }

    // logout separately (it kills the session)
    const logoutNoCsrf = await api("POST", "/api/auth/logout", { jar });
    expect(logoutNoCsrf.status).toBe(403);
    const logout = await api("POST", "/api/auth/logout", { jar, csrf: csrfOf(jar) });
    expect(logout.status).toBe(204);

    // GET /api/admin/users needs no CSRF
    const jar2 = await webLogin();
    const users = await api("GET", "/api/admin/users", { jar: jar2 });
    expect(users.status).toBe(200);
    const usersBody = jb<{ users: unknown[] }>()(await users.json());
    expect(Array.isArray(usersBody.users)).toBe(true);
  }, 30_000);

  it("d) WS ticket auth, single-use, sync:delta push receipt", async () => {
    const jar = await webLogin();
    const ticketRes = await api("POST", "/api/auth/ws-ticket", { jar, csrf: csrfOf(jar) });
    expect(ticketRes.status).toBe(200);
    const ticket = jb<{ ticket: string }>()(await ticketRes.json()).ticket;

    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { origin: ORIGIN } });
    const messages: Record<string, unknown>[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "auth", ticket }));
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        if (messages.some((m) => m.type === "auth:ok")) {
          clearInterval(iv);
          resolve();
        }
      }, 5);
    });
    expect(messages.some((m) => m.type === "auth:ok")).toBe(true);

    // reuse same ticket on a second socket → auth:error
    const ws2 = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { origin: ORIGIN } });
    const msgs2: Record<string, unknown>[] = [];
    ws2.on("message", (data) => msgs2.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve, reject) => {
      ws2.once("open", resolve);
      ws2.once("error", reject);
    });
    ws2.send(JSON.stringify({ type: "auth", ticket }));
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        if (msgs2.some((m) => m.type === "auth:error")) {
          clearInterval(iv);
          resolve();
        }
      }, 5);
    });
    expect(msgs2.some((m) => m.type === "auth:error")).toBe(true);
    ws2.close();

    // a cookie+CSRF sync push → the first socket receives sync:delta
    const epoch = getMeta(h.db, "sync_epoch")!;
    const cursorRow = h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = (SELECT user_id FROM device_sessions WHERE id = (SELECT device_id FROM ws_tickets LIMIT 1))").get() as { latest_cursor: number } | undefined;
    void cursorRow;
    const push = await api("POST", "/api/sync/push", {
      jar,
      csrf: csrfOf(jar),
      body: {
        syncEpoch: epoch,
        lastSyncedCursor: 999999999,
        idempotencyKey: "ws-delta-test-key-000001",
        conversations: [],
        messages: [],
        preferences: null,
      },
    });
    void push; // cursor may be stale — use proper cursor instead
    // proper push with real cursor
    const meRes = await api("GET", "/api/auth/me", { jar });
    const myUserId = jb<{ user: { id: string } }>()(await meRes.json()).user.id;
    const cur = h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(myUserId) as { latest_cursor: number };
    const before = messages.length;
    const push2 = await api("POST", "/api/sync/push", {
      jar,
      csrf: csrfOf(jar),
      body: {
        syncEpoch: epoch,
        lastSyncedCursor: cur.latest_cursor,
        idempotencyKey: "ws-delta-test-key-000002",
        conversations: [{ id: "ws-conv-1", baseVersion: null, title: "t", updatedAt: 1_000_000 }],
        messages: [],
        preferences: null,
      },
    });
    expect(push2.status).toBe(200);
    await new Promise<void>((resolve) => {
      const iv = setInterval(() => {
        if (messages.slice(before).some((m) => m.type === "sync:delta")) {
          clearInterval(iv);
          resolve();
        }
      }, 5);
      setTimeout(() => {
        clearInterval(iv);
        resolve();
      }, 3000);
    });
    expect(messages.slice(before).some((m) => m.type === "sync:delta")).toBe(true);
    ws.close();
  }, 15_000);

  it("e) providers: POST creates 201, PUT keeps same id, member PUT on shared → 403", async () => {
    const jar = await webLogin();
    const create = await api("POST", "/api/providers", { jar, csrf: csrfOf(jar), body: upsertBody() });
    expect(create.status).toBe(201);
    const created = jb<{ id: string; name: string }>()(await create.json());
    expect(created.id).toBeTypeOf("string");
    const put = await api("PUT", `/api/providers/${created.id}`, {
      jar,
      csrf: csrfOf(jar),
      body: upsertBody({ name: "updated name", sharedWithMembers: true, sharedModelIds: ["gpt-4o"] }),
    });
    expect(put.status).toBe(200);
    const updated = jb<{ id: string; name: string }>()(await put.json());
    expect(updated.id).toBe(created.id);
    expect(updated.name).toBe("updated name");

    // member PUT on the shared provider → 403
    const memberRes = await api("POST", "/api/admin/members", { jar, csrf: csrfOf(jar), body: { displayName: "MM" } });
    const accessKey = jb<{ accessKeyOnce: string }>()(await memberRes.json()).accessKeyOnce;
    const mJar = new CookieJar();
    await api("POST", "/api/auth/key/login", {
      jar: mJar,
      body: { accessKey, deviceName: "m-web", platform: "web" },
    });
    const mPut = await api("PUT", `/api/providers/${created.id}`, {
      jar: mJar,
      csrf: csrfOf(mJar),
      body: upsertBody(),
    });
    expect(mPut.status).toBe(403);
  });

  it("f) device pairing: web start 400 detail; native start → preview/decision → poll tokens; never tokens in web JSON", async () => {
    const jar = await webLogin();
    const webStart = await api("POST", "/api/auth/device/start", {
      jar,
      csrf: csrfOf(jar),
      body: { deviceName: "webdev", platform: "web" },
    });
    expect(webStart.status).toBe(400);
    expect(jb<{ error: { details: { reason: string } } }>()(await webStart.json()).error.details.reason).toBe(
      "web_pairing_start_unsupported",
    );

    const start = await api("POST", "/api/auth/device/start", {
      origin: null,
      body: { deviceName: "native-dev", platform: "android" },
    });
    expect(start.status).toBe(200);

    const { deviceCode, userCode } = jb<{ deviceCode: string; userCode: string }>()(await start.json());

    const preview = await api("POST", "/api/auth/device/preview", { jar, csrf: csrfOf(jar), body: { userCode } });
    expect(preview.status).toBe(200);
    const decision = await api("POST", "/api/auth/device/decision", {
      jar,
      csrf: csrfOf(jar),
      body: { userCode, decision: "approve" },
    });
    expect(decision.status).toBe(200);
    expect(jb<{ status: string }>()(await decision.json()).status).toBe("approved");

    const poll = await api("POST", "/api/auth/device/poll", { origin: null, body: { deviceCode } });
    expect(poll.status).toBe(200);
    const pollBody = jb<Record<string, unknown>>()(await poll.json());
    expect(pollBody.status).toBe("approved");
    const pollAuth = jb<{ accessToken: string; refreshToken: string }>()(pollBody.auth);
    expect(pollAuth.accessToken).toBeTypeOf("string");
    expect(pollAuth.refreshToken).toBeTypeOf("string");
  });

  it("g) web refresh rotates cookies, no tokens in body; replayed os_rt → 401 refresh_token_reused + cookies cleared", async () => {
    const jar = await webLogin();
    const oldRt = jar.get("os_rt")!;
    const res = await api("POST", "/api/auth/web/refresh", { jar, csrf: csrfOf(jar) });
    expect(res.status).toBe(200);
    const body = jb<Record<string, unknown>>()(await res.json());
    expect(body).not.toHaveProperty("accessToken");
    expect(body).not.toHaveProperty("refreshToken");
    expect(jar.get("os_rt")).not.toBe(oldRt);

    // replay the old refresh token: craft a jar pinned to the old value
    const replayJar = new CookieJar();
    const loginRes = await api("POST", "/api/auth/key/login", {
      jar: replayJar,
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "web-x", platform: "web" },
    });
    void loginRes;
    // overwrite os_rt with the stolen old one — but os_rt belongs to the FIRST session's device
    // simulate theft: use the same jar (same device) replaying the consumed token
    const theftJar = jar;
    // restore the consumed rt into the jar manually by re-setting cookie — the jar stores per name;
    // simplest: perform a raw fetch with a hand-built cookie header
    const res2 = await fetch(`${base}/api/auth/web/refresh`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "x-csrf-token": csrfOf(jar),
        cookie: `os_rt=${oldRt}; os_csrf=${csrfOf(jar)}`,
      },
    });
    expect(res2.status).toBe(401);
    expect(jb<{ error: { code: string } }>()(await res2.json()).error.code).toBe("refresh_token_reused");
    const setCookies = res2.headers.getSetCookie();
    expect(setCookies.some((sc) => sc.startsWith("os_at=") && sc.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((sc) => sc.startsWith("os_rt=") && sc.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((sc) => sc.startsWith("os_csrf=") && sc.includes("Max-Age=0"))).toBe(true);
    void theftJar;
  });

  it("h) logout → 204, clears cookies; /me afterwards → 401", async () => {
    const jar = await webLogin();
    const res = await api("POST", "/api/auth/logout", { jar, csrf: csrfOf(jar) });
    expect(res.status).toBe(204);
    expect(jar.has("os_at")).toBe(false);
    expect(jar.has("os_rt")).toBe(false);
    expect(jar.has("os_csrf")).toBe(false);
    const me = await api("GET", "/api/auth/me", { jar });
    expect(me.status).toBe(401);
  });

  it("i) Bearer POST /api/sync/push without any CSRF header → 200", async () => {
    h.clock.advance(61_000);
    const loginRes = await api("POST", "/api/auth/key/login", {
      origin: null,
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "native-x", platform: "android" },
    });
    const { accessToken, user } = jb<{ accessToken: string; user: { id: string } }>()(await loginRes.json());
    const epoch = getMeta(h.db, "sync_epoch")!;
    const cur = h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(user.id) as {
      latest_cursor: number;
    };
    const res = await api("POST", "/api/sync/push", {
      token: accessToken,
      origin: null,
      body: {
        syncEpoch: epoch,
        lastSyncedCursor: cur.latest_cursor,
        idempotencyKey: "bearer-no-csrf-key-00001",
        conversations: [],
        messages: [],
        preferences: null,
      },
    });
    expect(res.status).toBe(200);
  });

  it("j) CORS preflight + actual request from tauri://localhost; disallowed origin → no ACAO", async () => {
    const preflight = await fetch(`${base}/api/sync/push`, {
      method: "OPTIONS",
      headers: {
        origin: "tauri://localhost",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type, x-csrf-token",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

    // actual Bearer request from tauri origin
    h.clock.advance(61_000);
    const loginRes = await api("POST", "/api/auth/key/login", {
      origin: null,
      body: { accessKey: "test-bootstrap-admin-key-32chars!", deviceName: "native-y", platform: "android" },
    });
    const { accessToken } = jb<{ accessToken: string }>()(await loginRes.json());
    const res = await fetch(`${base}/api/auth/me`, {
      headers: { origin: "tauri://localhost", authorization: `Bearer ${accessToken}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
    expect(res.headers.get("vary")).toContain("Origin");
    expect(res.headers.get("access-control-expose-headers")).toContain("Retry-After");

    const bad = await fetch(`${base}/api/auth/me`, {
      headers: { origin: "https://evil.example", authorization: `Bearer ${accessToken}` },
    });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });
});
