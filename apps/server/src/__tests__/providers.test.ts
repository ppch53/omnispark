import { describe, it, expect } from "vitest";
import {
  ListProvidersResponseSchema,
  OwnProviderViewSchema,
  TestProviderResponseSchema,
} from "@omnispark/shared";
import { createTestHarness, TEST_ENV } from "./harness.js";
import { createFakeUpstream, createTestOutbound } from "./upstream.js";
import { aesGcmDecrypt } from "../lib/crypto.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const MODELS = [
  { id: "gpt-4o", label: "GPT-4o" },
  { id: "gpt-4o-mini", label: "mini" },
];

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

describe("providers CRUD + ownership", () => {
  it("creates, lists, updates, deletes own provider with schema-valid views", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const create = await h.request("POST", "/api/providers", { body: upsertBody(), token: admin.accessToken });
    expect(create.status).toBe(201);
    const created = jb<{ id: string; hasApiKey: boolean; apiKeyHint: string }>()(await create.json());
    OwnProviderViewSchema.parse(created);
    expect(created.hasApiKey).toBe(true);
    expect(created.apiKeyHint).toBe("…abcd");
    expect(created.apiKeyHint).not.toContain("sk-test");

    const list = await h.request("GET", "/api/providers", { token: admin.accessToken });
    const listBody = await list.json();
    expect(() => ListProvidersResponseSchema.parse(listBody)).not.toThrow();

    const upd = await h.request("PUT", `/api/providers/${created.id}`, {
      body: upsertBody({ name: "renamed", apiKey: null }),
      token: admin.accessToken,
    });
    expect(upd.status).toBe(200);
    const updated = jb<{ name: string; hasApiKey: boolean }>()(await upd.json());
    expect(updated.name).toBe("renamed");
    expect(updated.hasApiKey).toBe(true); // key kept

    const del = await h.request("DELETE", `/api/providers/${created.id}`, { token: admin.accessToken });
    expect(del.status).toBe(204);
    const list2 = jb<{ providers: unknown[] }>()(
      await (await h.request("GET", "/api/providers", { token: admin.accessToken })).json(),
    );
    expect(list2.providers).toHaveLength(0);
  });

  it("encrypts keys with v1. format and provider AAD; wrong AAD fails", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const create = await h.request("POST", "/api/providers", { body: upsertBody(), token: admin.accessToken });
    const created = jb<{ id: string }>()(await create.json());
    const row = h.db.prepare("SELECT api_key_enc FROM providers WHERE id = ?").get(created.id) as {
      api_key_enc: string;
    };
    expect(row.api_key_enc.startsWith("v1.")).toBe(true);
    expect(row.api_key_enc).not.toContain("sk-test");
    const dec = aesGcmDecrypt(h.deps.config.serverEncryptionKey, row.api_key_enc, `provider:${created.id}`);
    expect(new TextDecoder().decode(dec)).toBe("sk-test-secret-key-1234567890abcd");
    expect(() =>
      aesGcmDecrypt(h.deps.config.serverEncryptionKey, row.api_key_enc, "provider:other"),
    ).toThrow();
  });

  it("member never sees other members' providers; shared view physically omits secrets", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await h.request("POST", "/api/providers", {
      body: upsertBody({ sharedWithMembers: true, sharedModelIds: ["gpt-4o"] }),
      token: admin.accessToken,
    });
    const member = await h.createMember("m@test.dev");
    // login member with their access key
    const memberLoginRes = await h.loginKey("android", member.accessKey);
    expect(memberLoginRes.status).toBe(200);
    const memberToken = jb<{ accessToken: string }>()(await memberLoginRes.json()).accessToken;

    const list = await h.request("GET", "/api/providers", { token: memberToken });
    const body = jb<{ providers: Record<string, unknown>[] }>()(await list.json());
    ListProvidersResponseSchema.parse(body);
    expect(body.providers).toHaveLength(1);
    const shared = body.providers[0]!;
    expect(shared.isShared).toBe(true);
    expect(shared.models).toHaveLength(1);
    // physical omission — no secret-bearing fields anywhere
    expect("baseUrl" in shared).toBe(false);
    expect("hasApiKey" in shared).toBe(false);
    expect("apiKeyHint" in shared).toBe(false);
    expect("sharedWithMembers" in shared).toBe(false);
    expect("sharedModelIds" in shared).toBe(false);
    expect(JSON.stringify(shared)).not.toContain("upstream.test");
    expect(JSON.stringify(shared)).not.toContain("abcd");

    // member cannot modify the shared provider: 403
    const put = await h.request("PUT", `/api/providers/${shared.id}`, {
      body: upsertBody({ name: "hijack" }),
      token: memberToken,
    });
    expect(put.status).toBe(403);
    const del = await h.request("DELETE", `/api/providers/${shared.id}`, { token: memberToken });
    expect(del.status).toBe(403);
    const test = await h.request("POST", `/api/providers/${shared.id}/test`, { token: memberToken });
    expect(test.status).toBe(403);

    // member's own provider invisible to admin-foreign member B
    const memberB = await h.createMember("b@test.dev");
    const bLogin = await h.loginKey("android", memberB.accessKey);
    const bToken = jb<{ accessToken: string }>()(await bLogin.json()).accessToken;
    const ownCreate = await h.request("POST", "/api/providers", {
      body: upsertBody({ name: "A private" }),
      token: memberToken,
    });
    const ownId = jb<{ id: string }>()(await ownCreate.json()).id;
    const bList = jb<{ providers: { id: string }[] }>()(
      await (await h.request("GET", "/api/providers", { token: bToken })).json(),
    );
    expect(bList.providers.some((p) => p.id === ownId)).toBe(false);
    // B touching A's unshared provider → 404 (not 403)
    const bPut = await h.request("PUT", `/api/providers/${ownId}`, { body: upsertBody(), token: bToken });
    expect(bPut.status).toBe(404);
  });

  it("non-admin cannot share (403); sharedModelIds must be subset (400); direct mode clears key and sharing", async () => {
    const h = createTestHarness();
    const member = await h.createMember(null);
    const mLogin = await h.loginKey("android", member.accessKey);
    const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
    const shareAttempt = await h.request("POST", "/api/providers", {
      body: upsertBody({ sharedWithMembers: true, sharedModelIds: ["gpt-4o"] }),
      token: mToken,
    });
    expect(shareAttempt.status).toBe(403);

    const admin = await h.loginNative();
    const badSubset = await h.request("POST", "/api/providers", {
      body: upsertBody({ sharedWithMembers: true, sharedModelIds: ["nonexistent-model"] }),
      token: admin.accessToken,
    });
    expect(badSubset.status).toBe(400);

    // create vps then switch to direct → key cleared, sharing cleared
    const create = await h.request("POST", "/api/providers", {
      body: upsertBody({ sharedWithMembers: true, sharedModelIds: ["gpt-4o"] }),
      token: admin.accessToken,
    });
    const id = jb<{ id: string }>()(await create.json()).id;
    const toDirect = await h.request("PUT", `/api/providers/${id}`, {
      body: upsertBody({ routeMode: "direct", apiKey: undefined, sharedWithMembers: false, sharedModelIds: [] }),
      token: admin.accessToken,
    });
    expect(toDirect.status).toBe(200);
    const row = h.db.prepare("SELECT api_key_enc, shared_with_members FROM providers WHERE id = ?").get(id) as {
      api_key_enc: string | null;
      shared_with_members: number;
    };
    expect(row.api_key_enc).toBeNull();
    expect(row.shared_with_members).toBe(0);
    // direct-mode test endpoint → 400 route_mode_direct
    const testRes = await h.request("POST", `/api/providers/${id}/test`, { token: admin.accessToken });
    expect(testRes.status).toBe(400);
    expect(jb<{ error: { code: string } }>()(await testRes.json()).error.code).toBe("route_mode_direct");
  });

  it("broadcasts providers:changed to owner sockets only when sharing unchanged; to all when sharing changes", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const sent: { user: unknown[]; all: unknown[] } = { user: [], all: [] };
    const origUser = h.deps.hub.sendToUser.bind(h.deps.hub);
    const origAll = h.deps.hub.sendToAll.bind(h.deps.hub);
    h.deps.hub.sendToUser = (u: string, f: unknown) => {
      sent.user.push(f);
      return origUser(u, f as never);
    };
    h.deps.hub.sendToAll = (f: unknown) => {
      sent.all.push(f);
      return origAll(f as never);
    };
    await h.request("POST", "/api/providers", { body: upsertBody(), token: admin.accessToken });
    expect(sent.user.length).toBe(1);
    expect(sent.all.length).toBe(0);
    // now create shared → broadcast to all
    await h.request("POST", "/api/providers", {
      body: upsertBody({ sharedWithMembers: true, sharedModelIds: ["gpt-4o"] }),
      token: admin.accessToken,
    });
    expect(sent.all.length).toBe(1);
    expect(jb<{ type: string }>()(sent.all[0]).type).toBe("providers:changed");
  });
});

describe("provider test + models endpoints", () => {
  it("test endpoint maps upstream errors to fixed codes, success when models parse", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      if (req.url?.includes("/models")) {
        if (req.headers.authorization === "Bearer sk-test-secret-key-1234567890abcd") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "gpt-4o" }] }));
        } else {
          res.writeHead(401);
          res.end("bad key");
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream) });
      const admin = await h.loginNative();
      const create = await h.request("POST", "/api/providers", { body: upsertBody({ baseUrl: "http://api.upstream.test/v1" }), token: admin.accessToken });
      const id = jb<{ id: string }>()(await create.json()).id;
      const testRes = await h.request("POST", `/api/providers/${id}/test`, { token: admin.accessToken });
      expect(testRes.status).toBe(200);
      const body = await testRes.json();
      TestProviderResponseSchema.parse(body);
      expect(jb<{ ok: boolean }>()(body).ok).toBe(true);

      // models endpoint
      const models = await h.request("GET", `/api/providers/${id}/models`, { token: admin.accessToken });
      expect(models.status).toBe(200);
      expect(jb<{ models: { id: string }[] }>()(await models.json()).models[0]?.id).toBe("gpt-4o");
    } finally {
      await upstream.close();
    }
  });

  it("test endpoint reports upstream_auth on 401 without leaking body", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key sk-test-secret-key-1234567890abcd" } }));
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream) });
      const admin = await h.loginNative();
      const create = await h.request("POST", "/api/providers", { body: upsertBody({ baseUrl: "http://api.upstream.test/v1" }), token: admin.accessToken });
      const id = jb<{ id: string }>()(await create.json()).id;
      const testRes = await h.request("POST", `/api/providers/${id}/test`, { token: admin.accessToken });
      const body = jb<{ ok: boolean; errorCode: string; message: string }>()(await testRes.json());
      TestProviderResponseSchema.parse(body);
      expect(body.ok).toBe(false);
      expect(body.errorCode).toBe("upstream_auth");
      expect(body.message).not.toContain("sk-test");
      expect(body.message).not.toContain("invalid api key");
    } finally {
      await upstream.close();
    }
  });

  it("test endpoint reports ssrf_blocked for private resolution", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    try {
      const outbound = createTestOutbound(upstream, { lookupMap: { "api.upstream.test": "10.0.0.5" } });
      const h = createTestHarness({ outbound });
      const admin = await h.loginNative();
      const create = await h.request("POST", "/api/providers", { body: upsertBody({ baseUrl: "http://api.upstream.test/v1" }), token: admin.accessToken });
      const id = jb<{ id: string }>()(await create.json()).id;
      const testRes = await h.request("POST", `/api/providers/${id}/test`, { token: admin.accessToken });
      const body = jb<{ ok: boolean; errorCode: string }>()(await testRes.json());
      expect(body.ok).toBe(false);
      expect(body.errorCode).toBe("ssrf_blocked");
    } finally {
      await upstream.close();
    }
  });

  it("models endpoint returns 502 upstream_error when upstream fails", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream) });
      const admin = await h.loginNative();
      const create = await h.request("POST", "/api/providers", { body: upsertBody({ baseUrl: "http://api.upstream.test/v1" }), token: admin.accessToken });
      const id = jb<{ id: string }>()(await create.json()).id;
      const models = await h.request("GET", `/api/providers/${id}/models`, { token: admin.accessToken });
      expect(models.status).toBe(502);
      expect(jb<{ error: { code: string } }>()(await models.json()).error.code).toBe("upstream_error");
    } finally {
      await upstream.close();
    }
  });

  it("unauthenticated requests are rejected", async () => {
    const h = createTestHarness();
    const res = await h.request("GET", "/api/providers", {});
    expect(res.status).toBe(401);
  });

  it("TEST_ENV sanity: keys configured", () => {
    expect(TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY.length).toBeGreaterThan(10);
  });
});

describe("leak canary (§18 Providers & leakage)", () => {
  it("canary key and private URL appear in NO output surface", async () => {
    const CANARY_KEY = "sk-test-LEAKCANARY123456";
    const CANARY_URL_PART = "secret-upstream.internal.example";
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `bad key ${CANARY_KEY} at https://${CANARY_URL_PART}/v1` }));
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream) });
      const admin = await h.loginNative();
      // note: http scheme used because the test dial hook cannot terminate TLS;
      // the host/scheme-independent leak assertions are unaffected
      const create = await h.request("POST", "/api/providers", {
        body: upsertBody({
          baseUrl: `http://${CANARY_URL_PART}/v1`,
          apiKey: CANARY_KEY,
          sharedWithMembers: true,
          sharedModelIds: ["gpt-4o"],
        }),
        token: admin.accessToken,
      });
      expect(create.status).toBe(201);
      const providerId = jb<{ id: string }>()(await create.json()).id;

      const surfaces: Record<string, string> = {};

      // TestProviderResponse
      const testRes = await h.request("POST", `/api/providers/${providerId}/test`, { token: admin.accessToken });
      surfaces.testProviderResponse = await testRes.text();

      // proxy SSE body (member using the shared provider → 401 upstream)
      const member = await h.createMember(null);
      const mLogin = await h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const proxy = await h.request("POST", "/api/proxy/chat/completions", {
        body: {
          providerId,
          modelId: "gpt-4o",
          messages: [{ role: "user", content: "hi", attachmentIds: [] }],
        },
        token: mToken,
      });
      surfaces.sseBody = await proxy.text();

      // provider list responses for both users
      surfaces.listAdmin = await (await h.request("GET", "/api/providers", { token: admin.accessToken })).text();
      surfaces.listMember = await (await h.request("GET", "/api/providers", { token: mToken })).text();

      // REST error bodies (models endpoint 502)
      surfaces.modelsError = await (await h.request("GET", `/api/providers/${providerId}/models`, { token: admin.accessToken })).text();

      // usage_logs rows
      surfaces.usageLogs = JSON.stringify(
        h.db.prepare("SELECT * FROM usage_logs").all(),
      );

      // captured logs
      surfaces.logs = h.logLines.join("\n");

      for (const [name, text] of Object.entries(surfaces)) {
        expect(text, `${name} must not contain canary key`).not.toContain("LEAKCANARY");
        // the owner's own list view legitimately includes baseUrl by design;
        // every other surface must not expose the private host
        if (name !== "listAdmin") {
          expect(text, `${name} must not contain private host`).not.toContain(CANARY_URL_PART);
        }
      }
      // the SSE terminal error is the safe mapped one
      expect(surfaces.sseBody).toContain("upstream_auth");
    } finally {
      await upstream.close();
    }
  });
});
