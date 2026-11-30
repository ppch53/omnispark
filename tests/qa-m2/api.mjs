// Black-box checks against a REAL server. Use a disposable database/account.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const origin = process.env.M2_ORIGIN;
const adminKey = process.env.M2_ADMIN_KEY;
if (!origin || !adminKey)
  throw new Error("M2_ORIGIN and M2_ADMIN_KEY are required");
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, status: "PASS" });
  } catch (e) {
    results.push({
      name,
      status: "FAIL",
      message: String(e.message).slice(0, 300),
    });
  }
}
class Client {
  cookies = new Map();
  constructor(token) {
    this.token = token;
  }
  async call(method, path, body, { csrf = true, originHeader = origin } = {}) {
    const headers = { Origin: originHeader };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.cookies.size)
      headers.Cookie = [...this.cookies]
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    if (csrf && this.cookies.has("os_csrf"))
      headers["X-CSRF-Token"] = this.cookies.get("os_csrf");
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    for (const c of res.headers.getSetCookie()) {
      const [n, v] = c.split(";")[0].split("=");
      if (v) this.cookies.set(n, v);
      else this.cookies.delete(n);
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text, headers: res.headers };
  }
}
const anon = new Client();
async function nativeLogin(key, name = "M2 API device") {
  const r = await anon.call("POST", "/api/auth/key/login", {
    accessKey: key,
    deviceName: name,
    platform: "android",
  });
  assert.equal(r.status, 200);
  return { ...r.json, client: new Client(r.json.accessToken) };
}
async function full(c) {
  const r = await c.call("GET", "/api/sync/pull?mode=full&cursor=0");
  assert.equal(r.status, 200);
  return r.json;
}
async function push(c, patch, extra = {}) {
  const s = await full(c);
  return c.call("POST", "/api/sync/push", {
    syncEpoch: s.syncEpoch,
    lastSyncedCursor: s.nextCursor,
    idempotencyKey: randomUUID(),
    conversations: [],
    messages: [],
    preferences: null,
    ...patch,
    ...extra,
  });
}
const login = await nativeLogin(adminKey);
const admin = login.client;
const web = new Client();
let member, memberLogin, provider;
const providerBody = {
  name: "M2 restricted provider",
  kind: "openai_compatible",
  routeMode: "vps_proxy",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "m2-synthetic-key-not-an-upstream-credential",
  models: [
    { id: "m2-allowed", label: "Allowed" },
    { id: "m2-denied", label: "Denied" },
  ],
  sharedWithMembers: true,
  sharedModelIds: ["m2-allowed"],
};
const chat = (modelId = "m2-denied") => ({
  providerId: provider.id,
  modelId,
  messages: [{ role: "user", content: "M2 authorization check" }],
});

await check("production HTML, CSP, health, API/SPA boundary", async () => {
  const h = await anon.call("GET", "/api/health");
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  const page = await anon.call("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.text, /assets\/.*\.js/);
  assert.match(page.headers.get("content-security-policy"), /default-src/);
  assert.equal((await anon.call("GET", "/api/not-a-route")).status, 404);
});
await check(
  "Web login: cookie flags, no JSON tokens, CSRF and origin rejection, refresh rotation",
  async () => {
    const r = await web.call("POST", "/api/auth/key/login", {
      accessKey: adminKey,
      deviceName: "M2 Web API",
      platform: "web",
    });
    assert.equal(r.status, 200);
    assert.ok(!("accessToken" in r.json) && !("refreshToken" in r.json));
    assert.equal(web.cookies.size, 3);
    assert.match(
      r.headers.getSetCookie().find((c) => c.startsWith("os_rt=")),
      /Path=\/api\/auth\/web/,
    );
    assert.match(
      r.headers.getSetCookie().find((c) => c.startsWith("os_at=")),
      /HttpOnly/,
    );
    assert.equal(
      (
        await web.call("POST", "/api/auth/ws-ticket", undefined, {
          csrf: false,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await web.call("POST", "/api/auth/ws-ticket", undefined, {
          originHeader: "https://evil.invalid",
        })
      ).status,
      403,
    );
    assert.equal((await web.call("POST", "/api/auth/ws-ticket")).status, 200);
    const old = web.cookies.get("os_rt");
    web.cookies.delete("os_at");
    assert.equal((await web.call("GET", "/api/auth/me")).status, 401);
    const refreshed = await web.call("POST", "/api/auth/web/refresh");
    assert.equal(refreshed.status, 200);
    assert.notEqual(web.cookies.get("os_rt"), old);
    assert.ok(!("accessToken" in refreshed.json));
    assert.equal((await web.call("GET", "/api/auth/me")).status, 200);
  },
);
await check(
  "admin invite creation/list/revoke; member key is returned only at issuance",
  async () => {
    const i = await admin.call("POST", "/api/admin/invites", {
      maxUses: 1,
      expiresInHours: 24,
      note: "M2 QA",
    });
    assert.equal(i.status, 201);
    assert.equal(
      (await admin.call("DELETE", `/api/admin/invites/${i.json.id}`)).status,
      204,
    );
    const r = await admin.call("POST", "/api/admin/members", {
      displayName: "M2 member",
      email: `m2-${randomUUID()}@example.invalid`,
    });
    assert.equal(r.status, 201);
    member = r.json;
    assert.ok(member.accessKeyOnce.length >= 32);
    const list = await admin.call("GET", "/api/admin/users");
    assert.equal(list.status, 200);
    assert.ok(!JSON.stringify(list.json).includes(member.accessKeyOnce));
    assert.ok(!JSON.stringify(list.json).includes("accessKeyOnce"));
    memberLogin = await nativeLogin(member.accessKeyOnce);
  },
);
await check(
  "key rotation: old key immediately rejected, new key works",
  async () => {
    const r = await admin.call(
      "POST",
      `/api/admin/users/${member.user.id}/access-key`,
    );
    assert.equal(r.status, 200);
    assert.equal(
      (
        await anon.call("POST", "/api/auth/key/login", {
          accessKey: member.accessKeyOnce,
          deviceName: "old key",
          platform: "android",
        })
      ).status,
      401,
    );
    member.accessKeyOnce = r.json.accessKeyOnce;
    memberLogin = await nativeLogin(member.accessKeyOnce);
  },
);
await check(
  "native 6-character pairing, preview before approval, single consumption and device revoke",
  async () => {
    const r = await anon.call("POST", "/api/auth/device/start", {
      deviceName: "M2 paired Android",
      platform: "android",
    });
    assert.equal(r.status, 200);
    assert.match(r.json.userCode, /^[A-HJ-NP-Z2-9]{6}$/);
    const p = await web.call("POST", "/api/auth/device/preview", {
      userCode: r.json.userCode,
    });
    assert.equal(p.status, 200);
    assert.equal(p.json.deviceName, "M2 paired Android");
    assert.ok(!("deviceCode" in p.json));
    assert.equal(
      (
        await web.call("POST", "/api/auth/device/decision", {
          userCode: r.json.userCode,
          decision: "approve",
        })
      ).status,
      200,
    );
    const poll = await anon.call("POST", "/api/auth/device/poll", {
      deviceCode: r.json.deviceCode,
    });
    assert.equal(poll.json.status, "approved");
    const device = new Client(poll.json.auth.accessToken);
    assert.equal((await device.call("GET", "/api/auth/me")).status, 200);
    assert.equal(
      (await web.call("DELETE", `/api/auth/devices/${poll.json.auth.deviceId}`))
        .status,
      204,
    );
    assert.equal((await device.call("GET", "/api/auth/me")).status, 401);
    await new Promise((r) => setTimeout(r, 5100));
    assert.equal(
      (
        await anon.call("POST", "/api/auth/device/poll", {
          deviceCode: r.json.deviceCode,
        })
      ).json.status,
      "consumed",
    );
    assert.equal(
      (
        await anon.call("POST", "/api/auth/device/start", {
          deviceName: "invalid web",
          platform: "web",
        })
      ).status,
      400,
    );
  },
);
await check(
  "shared provider field/model isolation and member CRUD/test/model-probe denial",
  async () => {
    const r = await admin.call("POST", "/api/providers", providerBody);
    assert.equal(r.status, 201);
    provider = r.json;
    const c = memberLogin.client;
    const list = await c.call("GET", "/api/providers");
    const p = list.json.providers.find((p) => p.id === provider.id);
    assert.equal(p.isShared, true);
    assert.deepEqual(
      p.models.map((m) => m.id),
      ["m2-allowed"],
    );
    for (const key of [
      "baseUrl",
      "apiKey",
      "apiKeyHint",
      "hasApiKey",
      "sharedModelIds",
      "sharedWithMembers",
    ])
      assert.ok(!(key in p), key);
    for (const [m, s, b] of [
      ["PUT", "", providerBody],
      ["DELETE", ""],
      ["POST", "/test"],
      ["GET", "/models"],
    ])
      assert.equal(
        (await c.call(m, `/api/providers/${provider.id}${s}`, b)).status,
        403,
      );
    const denied = await c.call("POST", "/api/proxy/chat/completions", chat());
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error.code, "model_not_allowed");
  },
);
await check(
  "sharing off and switch to direct reject new member requests as model_not_allowed",
  async () => {
    assert.equal(
      (
        await admin.call("PUT", `/api/providers/${provider.id}`, {
          ...providerBody,
          apiKey: null,
          sharedWithMembers: false,
          sharedModelIds: [],
        })
      ).status,
      200,
    );
    let r = await memberLogin.client.call(
      "POST",
      "/api/proxy/chat/completions",
      chat("m2-allowed"),
    );
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "model_not_allowed");
    assert.equal(
      (
        await admin.call("PUT", `/api/providers/${provider.id}`, {
          ...providerBody,
          routeMode: "direct",
          apiKey: undefined,
          sharedWithMembers: false,
          sharedModelIds: [],
        })
      ).status,
      200,
    );
    r = await memberLogin.client.call(
      "POST",
      "/api/proxy/chat/completions",
      chat("m2-allowed"),
    );
    assert.equal(r.status, 403);
    assert.equal(r.json.error.code, "model_not_allowed");
  },
);
await check(
  "SSRF literal loopback/private/metadata/mapped IPv6 blocked at provider creation",
  async () => {
    for (const url of [
      "https://127.0.0.1",
      "https://10.0.0.1",
      "https://169.254.169.254",
      "https://[::1]",
      "https://[::ffff:127.0.0.1]",
    ]) {
      const p = await admin.call("POST", "/api/providers", {
        ...providerBody,
        baseUrl: url,
        sharedWithMembers: false,
        sharedModelIds: [],
      });
      assert.equal(p.status, 400);
      assert.equal(p.json.error.code, "ssrf_blocked");
    }
  },
);
await check(
  "sync create, idempotent replay, mismatched idempotency and stale epoch rejected",
  async () => {
    const s = await full(admin);
    const body = {
      syncEpoch: s.syncEpoch,
      lastSyncedCursor: s.nextCursor,
      idempotencyKey: randomUUID(),
      conversations: [
        {
          id: randomUUID(),
          baseVersion: null,
          title: "M2 replay",
          updatedAt: Date.now(),
        },
      ],
      messages: [],
      preferences: null,
    };
    const one = await admin.call("POST", "/api/sync/push", body);
    assert.equal(one.status, 200);
    assert.equal(one.json.acceptedConversationIds.length, 1);
    const two = await admin.call("POST", "/api/sync/push", body);
    assert.equal(two.status, 200);
    const { serverTime: time1, ...stable1 } = one.json;
    const { serverTime: time2, ...stable2 } = two.json;
    assert.deepEqual(stable2, stable1);
    assert.ok(time2 >= time1);
    const bad = await admin.call("POST", "/api/sync/push", {
      ...body,
      conversations: [],
    });
    assert.equal(bad.status, 409);
    assert.equal(bad.json.error.code, "idempotency_key_reused");
    const old = await admin.call("POST", "/api/sync/push", {
      ...body,
      syncEpoch: "old-epoch",
    });
    assert.equal(old.status, 409);
    assert.equal(old.json.error.code, "sync_epoch_mismatch");
    const reset = await admin.call(
      "GET",
      "/api/sync/pull?syncEpoch=old-epoch&cursor=0",
    );
    assert.equal(reset.json.resetRequired, true);
    assert.deepEqual(reset.json.messages, []);
  },
);
await check(
  "7-day selection promoted through dedicated endpoint, idempotently",
  async () => {
    const id = randomUUID();
    const r = await push(admin, {
      conversations: [
        {
          id,
          baseVersion: null,
          createType: "selection",
          title: "M2 selection",
          updatedAt: Date.now(),
        },
      ],
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.rejected, []);
    const sel = (await full(admin)).conversations.find((c) => c.id === id);
    assert.ok(sel.expiresAt > Date.now() + 6.9 * 86400000);
    const p = await admin.call("POST", `/api/selections/${id}/promote`);
    assert.equal(p.status, 200);
    assert.equal(p.json.conversation.type, "chat");
    assert.equal(p.json.conversation.expiresAt, null);
    const twice = await admin.call("POST", `/api/selections/${id}/promote`);
    assert.equal(twice.status, 200);
    assert.equal(
      twice.json.conversation.promotedAt,
      p.json.conversation.promotedAt,
    );
  },
);
await check(
  "rich text XSS, prototype keys and 20-level nesting rejected on real sync route",
  async () => {
    const id = randomUUID();
    await push(admin, {
      conversations: [{ id, baseVersion: null, updatedAt: Date.now() }],
    });
    let deep = { type: "text", text: "too deep" };
    for (let i = 0; i < 20; i++) deep = { type: "blockquote", content: [deep] };
    const docs = [
      {
        type: "doc",
        content: [
          {
            type: "text",
            text: "bad",
            marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
          },
        ],
      },
      JSON.parse('{"type":"doc","content":[],"__proto__":{"polluted":true}}'),
      { type: "doc", content: [deep] },
    ];
    for (const richDocJson of docs) {
      const r = await push(admin, {
        messages: [
          {
            id: randomUUID(),
            conversationId: id,
            baseVersion: null,
            role: "user",
            contentMarkdown: "invalid",
            richDocJson,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      });
      assert.equal(r.status, 400);
    }
  },
);
await check(
  "real WS sync:delta, >256KiB sync:hint; disable closes 4003 and blocks refresh",
  async () => {
    const c = memberLogin.client;
    const socket = new WebSocket(origin.replace(/^http/, "ws") + "/ws");
    const frames = [];
    socket.addEventListener("message", (e) => frames.push(JSON.parse(e.data)));
    const wait = async (type) => {
      const end = Date.now() + 7000;
      while (!frames.some((f) => f.type === type)) {
        if (Date.now() > end)
          throw new Error(
            `No ${type}; frames=${frames.map((f) => f.type).join(",")}`,
          );
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    try {
      await new Promise((res, rej) => {
        socket.addEventListener("open", res, { once: true });
        socket.addEventListener("error", rej, { once: true });
      });
      socket.send(
        JSON.stringify({ type: "auth", token: memberLogin.accessToken }),
      );
      await wait("auth:ok");
      const id = randomUUID();
      assert.equal(
        (
          await push(c, {
            conversations: [{ id, baseVersion: null, updatedAt: Date.now() }],
          })
        ).status,
        200,
      );
      await wait("sync:delta");
      const big = await push(c, {
        messages: [
          {
            id: randomUUID(),
            conversationId: id,
            baseVersion: null,
            role: "assistant",
            contentMarkdown: "x".repeat(140000),
            reasoning: "y".repeat(140000),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      });
      assert.equal(big.status, 200);
      assert.deepEqual(big.json.rejected, []);
      await wait("sync:hint");
      const closed = new Promise((res) =>
        socket.addEventListener("close", (e) => res(e.code), { once: true }),
      );
      assert.equal(
        (await admin.call("POST", `/api/admin/users/${member.user.id}/disable`))
          .status,
        204,
      );
      assert.equal(await closed, 4003);
      assert.ok(
        [401, 403].includes((await c.call("GET", "/api/auth/me")).status),
      );
      assert.ok(
        [401, 403].includes(
          (
            await anon.call("POST", "/api/auth/refresh", {
              refreshToken: memberLogin.refreshToken,
            })
          ).status,
        ),
      );
    } finally {
      socket.close();
    }
  },
);
if (process.env.M2_EXPECT_SEARCH === "1")
  await check(
    "real SearXNG search returns untrusted-context envelope within 8s (+1s transport)",
    async () => {
      const start = Date.now();
      const r = await admin.call("POST", "/api/search", {
        query: "OpenAI documentation",
        fetchTopPages: 1,
        mode: "searxng",
      });
      assert.equal(r.status, 200);
      assert.equal(r.json.engine, "searxng");
      assert.ok(r.json.citations.length > 0);
      assert.match(r.json.contextMarkdown, /<<<UNTRUSTED_WEB_CONTENT_BEGIN>>>/);
      assert.match(r.json.contextMarkdown, /<<<UNTRUSTED_WEB_CONTENT_END>>>/);
      assert.ok(Date.now() - start < 9000);
    },
  );
await check(
  "unconfigured R2 fails closed (NOT an R2 acceptance pass)",
  async () => {
    const r = await admin.call("POST", "/api/admin/backup/r2");
    if (r.status === 503) {
      assert.equal(r.json.error.code, "storage_unavailable");
      return;
    }
    throw new Error(
      `Unexpected backup status ${r.status}; run real R2 acceptance explicitly`,
    );
  },
);
await check("Web logout 204 clears cookies", async () => {
  assert.equal((await web.call("POST", "/api/auth/logout")).status, 204);
  assert.equal(web.cookies.size, 0);
});
if (provider) await admin.call("DELETE", `/api/providers/${provider.id}`);
console.log(
  JSON.stringify(
    {
      origin: origin.includes("127.0.0.1") ? origin : "[configured origin]",
      baseline: "247cd2191a31dab3fca8391ab5e298282d3de747",
      results,
      unverified: [
        "real TLS",
        "real OAuth callbacks",
        "real R2 lifecycle/restore",
        "real upstream SSE/reasoning/citations",
        "in-flight SSE revocation and stream budgets",
      ],
    },
    null,
    2,
  ),
);
if (results.some((r) => r.status === "FAIL")) process.exitCode = 1;
