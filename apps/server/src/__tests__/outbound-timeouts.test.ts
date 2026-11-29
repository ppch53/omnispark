import { describe, it, expect } from "vitest";
import { createTestHarness } from "./harness.js";
import { createFakeUpstream, createTestOutbound, insertProvider, parseSseBody } from "./upstream.js";
import { createOutboundClient } from "../net/outbound.js";
import { aesGcmEncrypt } from "../lib/crypto.js";
import net from "node:net";
import type { OutboundClient } from "../deps.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const MODELS = [{ id: "gpt-4o", label: "GPT-4o" }];
function upsertBody(overrides: Record<string, unknown> = {}) {
  return {
    name: "P",
    kind: "openai_compatible",
    routeMode: "vps_proxy",
    baseUrl: "https://api.upstream.test/v1",
    apiKey: "sk-test-key-1234",
    models: MODELS,
    sharedWithMembers: false,
    sharedModelIds: [],
    ...overrides,
  };
}

describe("outbound bodyTimeoutMs", () => {
  it("proxy passes headersTimeoutMs = IDLE_TIMEOUT and bodyTimeoutMs = 0", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    try {
      const real = createTestOutbound(upstream);
      const captured: { headersTimeoutMs?: number; bodyTimeoutMs?: number }[] = [];
      const capturing: OutboundClient = {
        ...real,
        request: (url, init) => {
          captured.push({ headersTimeoutMs: init.headersTimeoutMs, bodyTimeoutMs: init.bodyTimeoutMs });
          return real.request(url, init);
        },
      };
      const h = createTestHarness({ outbound: capturing, sseLimits: { IDLE_TIMEOUT_MS: 120_000 } });
      const login = await h.loginNative();
      const keyEnc = aesGcmEncrypt(h.deps.config.serverEncryptionKey, new TextEncoder().encode("sk-k"), "provider:pv");
      insertProvider(h.db, {
        id: "pv",
        ownerUserId: login.userId,
        baseUrl: "http://api.upstream.test/v1",
        apiKeyEnc: keyEnc,
      });
      const res = await h.request("POST", "/api/proxy/chat/completions", {
        body: { providerId: "pv", modelId: "gpt-4o", messages: [{ role: "user", content: "hi", attachmentIds: [] }] },
        token: login.accessToken,
      });
      await res.text();
      expect(captured).toHaveLength(1);
      expect(captured[0]!.headersTimeoutMs).toBe(120_000);
      expect(captured[0]!.bodyTimeoutMs).toBe(0);
    } finally {
      await upstream.close();
    }
  });

  it("body gap longer than default headers timeout does not error when bodyTimeoutMs = 0", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first");
      setTimeout(() => res.end("second"), 250); // gap > 100ms headers timeout below
    });
    try {
      const client = createOutboundClient({
        allowHttp: true,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dial: () => net.connect({ host: "127.0.0.1", port: upstream.port }),
      });
      const res = await client.request("http://x.test/", {
        method: "GET",
        userId: "u",
        headersTimeoutMs: 150,
        bodyTimeoutMs: 0,
      });
      const body = await client.readBody(res, 10_000);
      expect(new TextDecoder().decode(body)).toBe("firstsecond");
    } finally {
      await upstream.close();
    }
  }, 5000);
});

describe("provider baseUrl SSRF validation on write", () => {
  it("rejects http/userinfo/non-443/localhost/private-IP-literal bases with 400 ssrf_blocked", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const badSsrf = [
      "http://insecure.example.com/v1", // harness default validateUrl absent → strict https-only
      "https://example.com:8443/v1",
      "https://localhost/v1",
      "https://169.254.169.254/latest",
      "https://127.1/v1",
    ];
    for (const baseUrl of badSsrf) {
      const res = await h.request("POST", "/api/providers", {
        body: upsertBody({ baseUrl }),
        token: admin.accessToken,
      });
      expect(res.status, baseUrl).toBe(400);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("ssrf_blocked");
    }
    // userinfo is already rejected at schema level (SafeHttpUrlSchema)
    const userinfo = await h.request("POST", "/api/providers", {
      body: upsertBody({ baseUrl: "https://user:pw@example.com/v1" }),
      token: admin.accessToken,
    });
    expect(userinfo.status).toBe(400);
    // null baseUrl (official default) is fine
    const ok = await h.request("POST", "/api/providers", {
      body: upsertBody({ baseUrl: null }),
      token: admin.accessToken,
    });
    expect(ok.status).toBe(201);
    // valid https base accepted
    const ok2 = await h.request("POST", "/api/providers", {
      body: upsertBody({ baseUrl: "https://api.example.com/v1" }),
      token: admin.accessToken,
    });
    expect(ok2.status).toBe(201);
    // PUT validation applies too
    const id = jb<{ id: string }>()(await ok2.json()).id;
    const put = await h.request("PUT", `/api/providers/${id}`, {
      body: upsertBody({ baseUrl: "https://10.0.0.1/v1" }),
      token: admin.accessToken,
    });
    expect(put.status).toBe(400);
  });
});
