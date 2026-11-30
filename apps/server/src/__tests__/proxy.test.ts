import { describe, it, expect } from "vitest";
import { NormalizedSseEventSchema, type NormalizedSseEvent } from "@omnispark/shared";
import { createTestHarness, type TestHarness } from "./harness.js";
import { createFakeUpstream, createTestOutbound, insertProvider, parseSseBody, type FakeUpstream } from "./upstream.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { aesGcmEncrypt } from "../lib/crypto.js";
import type http from "node:http";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

interface Setup {
  h: TestHarness;
  upstream: FakeUpstream;
  token: string;
  userId: string;
  deviceId: string;
  providerId: string;
  close(): Promise<void>;
}

async function setupProxy(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  opts: {
    withImage?: boolean;
    sseLimits?: Partial<{ MAX_EVENT_BYTES: number; MAX_TOTAL_BYTES: number; IDLE_TIMEOUT_MS: number; MAX_DURATION_MS: number }>;
    ssePingMs?: number;
    outboundOpts?: { maxConcurrentPerUser?: number };
  } = {},
): Promise<Setup> {
  const upstream = await createFakeUpstream(handler);
  const objectStore = opts.withImage ? new MemoryObjectStore() : null;
  const h = createTestHarness({
    outbound: createTestOutbound(upstream, opts.outboundOpts),
    objectStore,
    sseLimits: opts.sseLimits,
    ssePingMs: opts.ssePingMs,
  });
  const login = await h.loginNative();
  const providerId = "prov-1";
  const keyEnc = aesGcmEncrypt(
    h.deps.config.serverEncryptionKey,
    new TextEncoder().encode("sk-upstream-key"),
    `provider:${providerId}`,
  );
  insertProvider(h.db, {
    id: providerId,
    ownerUserId: login.userId,
    baseUrl: "http://api.upstream.test/v1",
    apiKeyEnc: keyEnc,
    models: [{ id: "gpt-4o", label: "GPT-4o" }],
  });
  if (opts.withImage && objectStore) {
    const attId = "att-1";
    const r2Key = `users/${login.userId}/attachments/${attId}`;
    objectStore.simulateUpload(r2Key, new Uint8Array(PNG_1PX), "image/png");
    const now = h.clock.now();
    h.db.prepare(
      `INSERT INTO attachments (id, user_id, kind, status, filename, mime_type, declared_size, size_bytes, sha256, staging_key, r2_key, extracted_text, width, height, created_at, ready_at)
       VALUES (?, ?, 'image', 'ready', 'pix.png', 'image/png', ?, ?, NULL, ?, ?, NULL, 1, 1, ?, ?)`,
    ).run(attId, login.userId, PNG_1PX.length, PNG_1PX.length, `users/${login.userId}/uploads/${attId}`, r2Key, now, now);
  }
  return {
    h,
    upstream,
    token: login.accessToken,
    userId: login.userId,
    deviceId: login.deviceId,
    providerId,
    close: () => upstream.close(),
  };
}

function chatBody(providerId: string, overrides: Record<string, unknown> = {}) {
  return {
    providerId,
    modelId: "gpt-4o",
    messages: [{ role: "user", content: "hello", attachmentIds: [] }],
    ...overrides,
  };
}

function openaiSse(text: string, opts: { usage?: boolean } = {}): string {
  const chunk1 = JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] });
  let out = `data: ${chunk1}\n\n`;
  if (opts.usage) {
    out += `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`;
  } else {
    out += `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;
  }
  out += "data: [DONE]\n\n";
  return out;
}

function validEvents(text: string): NormalizedSseEvent[] {
  return parseSseBody(text).map((e) => NormalizedSseEventSchema.parse(e.json));
}

describe("proxy chat completions", () => {
  it("streams a normalized happy-path SSE with exactly one terminal event and usage_logs row", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(openaiSse("Hi there", { usage: true }));
    });
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(res.headers.get("cache-control")).toContain("no-cache");
      const events = validEvents(await res.text());
      expect(events[0]!.type).toBe("start");
      const types = events.map((e) => e.type);
      expect(types).toContain("delta");
      expect(types).toContain("usage");
      const terminals = events.filter((e) => e.type === "done" || e.type === "error");
      expect(terminals).toHaveLength(1);
      expect(terminals[0]!.type).toBe("done");
      expect(types.indexOf("usage")).toBe(types.indexOf("done") - 1);
      // usage_logs row written
      const row = s.h.db.prepare("SELECT * FROM usage_logs WHERE user_id = ?").get(s.userId) as {
        prompt_tokens: number;
        completion_tokens: number;
        error_code: string | null;
        provider_id: string;
      };
      expect(row.prompt_tokens).toBe(5);
      expect(row.completion_tokens).toBe(3);
      expect(row.error_code).toBeNull();
      // upstream request carried the decrypted key, never logged
      expect(s.upstream.requests[0]!.headers.authorization).toBe("Bearer sk-upstream-key");
      expect(s.h.logLines.join("\n")).not.toContain("sk-upstream-key");
    } finally {
      await s.close();
    }
  });

  it("non-2xx upstream → terminal error event mapped, safe message", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited, key sk-upstream-key quota" } }));
    });
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      const err = terminal[0]!;
      expect(err.type).toBe("error");
      if (err.type === "error") {
        expect(err.code).toBe("upstream_rate_limited");
        expect(err.message).not.toContain("sk-upstream-key");
      }
      const row = s.h.db.prepare("SELECT error_code FROM usage_logs WHERE user_id = ?").get(s.userId) as {
        error_code: string;
      };
      expect(row.error_code).toBe("upstream_rate_limited");
    } finally {
      await s.close();
    }
  });

  it("pre-stream rejects: unknown provider 404, wrong model 403, other user's provider 403", async () => {
    const s = await setupProxy((req, res) => {
      res.end();
    });
    try {
      const r1 = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody("no-such"),
        token: s.token,
      });
      expect(r1.status).toBe(404);
      const r2 = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, { modelId: "gpt-99" }),
        token: s.token,
      });
      expect(r2.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await r2.json()).error.code).toBe("model_not_allowed");

      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const r3 = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(r3.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await r3.json()).error.code).toBe("model_not_allowed");
    } finally {
      await s.close();
    }
  });

  it("shared provider usable by member for authorized model only", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(openaiSse("shared ok"));
    });
    try {
      s.h.db.prepare("UPDATE providers SET shared_with_members = 1, shared_model_ids_json = ? WHERE id = ?").run(
        JSON.stringify(["gpt-4o"]),
        s.providerId,
      );
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const ok = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(ok.status).toBe(200);
      const events = validEvents(await ok.text());
      expect(events.some((e) => e.type === "done")).toBe(true);
      // unauthorized model → 403
      const bad = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, { modelId: "gpt-4o-mini" }),
        token: mToken,
      });
      expect(bad.status).toBe(403);
    } finally {
      await s.close();
    }
  });

  it("owner switching to direct mode: member → 403 model_not_allowed, owner → 400 route_mode_direct", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(openaiSse("shared ok"));
    });
    try {
      s.h.db.prepare("UPDATE providers SET shared_with_members = 1, shared_model_ids_json = ? WHERE id = ?").run(
        JSON.stringify(["gpt-4o"]),
        s.providerId,
      );
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const ok = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(ok.status).toBe(200);
      expect(validEvents(await ok.text()).some((e) => e.type === "done")).toBe(true);
      const countAfterShared = s.upstream.requests.length;
      expect(countAfterShared).toBe(1);

      const put = await s.h.request("PUT", `/api/providers/${s.providerId}`, {
        body: {
          name: "My OpenAI",
          kind: "openai_compatible",
          routeMode: "direct",
          baseUrl: "http://api.upstream.test/v1",
          models: [{ id: "gpt-4o", label: "GPT-4o" }],
          sharedWithMembers: false,
          sharedModelIds: [],
        },
        token: s.token,
      });
      expect(put.status).toBe(200);

      const memberAfter = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(memberAfter.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await memberAfter.json()).error.code).toBe("model_not_allowed");

      const ownerAfter = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      expect(ownerAfter.status).toBe(400);
      expect(jb<{ error: { code: string } }>()(await ownerAfter.json()).error.code).toBe("route_mode_direct");
      expect(s.upstream.requests.length).toBe(countAfterShared);
    } finally {
      await s.close();
    }
  });

  it("inconsistent row defense: direct mode with sharing still on → member 403 model_not_allowed (not 400)", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(openaiSse("never"));
    });
    try {
      s.h.db
        .prepare("UPDATE providers SET shared_with_members = 1, shared_model_ids_json = ?, route_mode = 'direct' WHERE id = ?")
        .run(JSON.stringify(["gpt-4o"]), s.providerId);
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(res.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("model_not_allowed");
      expect(s.upstream.requests.length).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("inlines image attachments from object store into upstream request", async () => {
    const s = await setupProxy(
      (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(openaiSse("vision"));
      },
      { withImage: true },
    );
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, {
          messages: [{ role: "user", content: "what is this", attachmentIds: ["att-1"] }],
        }),
        token: s.token,
      });
      expect(res.status).toBe(200);
      await res.text();
      const upstreamBody = JSON.parse(s.upstream.requests[0]!.body) as {
        messages: { content: unknown }[];
      };
      const content = upstreamBody.messages[0]!.content;
      expect(Array.isArray(content)).toBe(true);
      const parts = content as { type: string; image_url?: { url: string } }[];
      const img = parts.find((p) => p.type === "image_url");
      expect(img?.image_url?.url.startsWith("data:image/png;base64,")).toBe(true);
    } finally {
      await s.close();
    }
  });

  it("image attachment request without object store → 503 storage_unavailable", async () => {
    const s = await setupProxy((req, res) => {
      res.end();
    });
    try {
      insertProvider(s.h.db, { id: "prov-x", ownerUserId: s.userId });
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, {
          messages: [{ role: "user", content: "hi", attachmentIds: ["att-1"] }],
        }),
        token: s.token,
      });
      expect(res.status).toBe(503);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("storage_unavailable");
    } finally {
      await s.close();
    }
  });

  it("revocation end-to-end: in-flight stream terminated with terminal error aborted on device revoke", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "start" }, finish_reason: null }] })}\n\n`);
      // never ends — hangs
    });
    try {
      const reqPromise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      // wait for the stream to be in-flight
      for (let i = 0; i < 100 && s.h.deps.streams.count() === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(s.h.deps.streams.count()).toBe(1);
      // admin revokes the device (same user/admin here)
      const revoke = await s.h.request("DELETE", `/api/auth/devices/${s.deviceId}`, { token: s.token });
      expect([200, 204]).toContain(revoke.status);
      const res = await reqPromise;
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]!.type).toBe("error");
      if (terminal[0]!.type === "error") expect(terminal[0]!.code).toBe("aborted");
    } finally {
      await s.close();
    }
  });

  it("revocation end-to-end: user disable aborts in-flight stream", async () => {
    const s = await setupProxy((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "start" }, finish_reason: null }] })}\n\n`);
    });
    try {
      // use a member as the streaming user; admin disables them
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const memberProvider = "prov-member";
      const keyEnc = aesGcmEncrypt(
        s.h.deps.config.serverEncryptionKey,
        new TextEncoder().encode("sk-member-key"),
        `provider:${memberProvider}`,
      );
      insertProvider(s.h.db, {
        id: memberProvider,
        ownerUserId: member.userId,
        baseUrl: "http://api.upstream.test/v1",
        apiKeyEnc: keyEnc,
      });
      const reqPromise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(memberProvider),
        token: mToken,
      });
      for (let i = 0; i < 100 && s.h.deps.streams.count() === 0; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(s.h.deps.streams.count()).toBe(1);
      const disable = await s.h.request("POST", `/api/admin/users/${member.userId}/disable`, { token: s.token });
      expect([200, 204]).toContain(disable.status);
      const res = await reqPromise;
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      if (terminal[0]!.type === "error") expect(terminal[0]!.code).toBe("aborted");
      else expect.unreachable();
    } finally {
      await s.close();
    }
  });

  it("cumulative byte budget → stream_budget_exceeded terminal event", async () => {
    const s = await setupProxy(
      (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // many small chunks exceeding the shrunk total budget
        const chunk = JSON.stringify({ choices: [{ delta: { content: "x".repeat(100) }, finish_reason: null }] });
        for (let i = 0; i < 50; i++) res.write(`data: ${chunk}\n\n`);
        res.end("data: [DONE]\n\n");
      },
      { sseLimits: { MAX_TOTAL_BYTES: 2000 } },
    );
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]!.type).toBe("error");
      if (terminal[0]!.type === "error") expect(terminal[0]!.code).toBe("stream_budget_exceeded");
    } finally {
      await s.close();
    }
  });

  it("single oversized event with real 256 KiB MAX_EVENT_BYTES triggers budget error", async () => {
    const big = "x".repeat(300 * 1024);
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = JSON.stringify({ choices: [{ delta: { content: big }, finish_reason: null }] });
      res.end(`data: ${chunk}\n\ndata: [DONE]\n\n`);
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream) });
      const login = await h.loginNative();
      const keyEnc = aesGcmEncrypt(
        h.deps.config.serverEncryptionKey,
        new TextEncoder().encode("sk-k"),
        "provider:pv",
      );
      insertProvider(h.db, {
        id: "pv",
        ownerUserId: login.userId,
        baseUrl: "http://api.upstream.test/v1",
        apiKeyEnc: keyEnc,
      });
      const res = await h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody("pv"),
        token: login.accessToken,
      });
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]!.type).toBe("error");
      if (terminal[0]!.type === "error") expect(terminal[0]!.code).toBe("stream_budget_exceeded");
    } finally {
      await upstream.close();
    }
  });

  it("max duration timer ends stream with timeout error", async () => {
    const s = await setupProxy(
      (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\n`);
      },
      { sseLimits: { MAX_DURATION_MS: 300, IDLE_TIMEOUT_MS: 60_000 } },
    );
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error" || e.type === "done");
      expect(terminal).toHaveLength(1);
      if (terminal[0]!.type === "error") expect(terminal[0]!.code).toBe("timeout");
      else expect.unreachable();
    } finally {
      await s.close();
    }
  });

  it("ssrf-blocked upstream resolution → terminal error never naming the address", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.end();
    });
    try {
      const h = createTestHarness({
        outbound: createTestOutbound(upstream, { lookupMap: { "api.upstream.test": "169.254.169.254" } }),
      });
      const login = await h.loginNative();
      const keyEnc = aesGcmEncrypt(h.deps.config.serverEncryptionKey, new TextEncoder().encode("sk-k"), "provider:pv");
      insertProvider(h.db, {
        id: "pv",
        ownerUserId: login.userId,
        baseUrl: "http://api.upstream.test/v1",
        apiKeyEnc: keyEnc,
      });
      const res = await h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody("pv"),
        token: login.accessToken,
      });
      const events = validEvents(await res.text());
      const terminal = events.filter((e) => e.type === "error");
      expect(terminal).toHaveLength(1);
      if (terminal[0]!.type === "error") {
        expect(terminal[0]!.code).toBe("upstream_unavailable");
        expect(terminal[0]!.message).not.toContain("169.254");
      }
    } finally {
      await upstream.close();
    }
  });

  it("concurrency slot exhaustion → 429 before streaming", async () => {
    const enders: (() => void)[] = [];
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => (resolveReady = r));
    const s = await setupProxy(
      (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\n`);
        enders.push(() => res.end("data: [DONE]\n\n"));
        resolveReady();
      },
      { outboundOpts: { maxConcurrentPerUser: 1 } },
    );
    try {
      const firstPromise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      // wait until the upstream handler has actually pushed its ender, otherwise a fast
      // 429 for the second request can arrive before it and the first stream never ends
      await ready;
      const second = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.token,
      });
      expect(second.status).toBe(429);
      expect(jb<{ error: { code: string } }>()(await second.json()).error.code).toBe(
        "too_many_concurrent_requests",
      );
      for (const end of enders) end();
      enders.length = 0;
      const first = await firstPromise;
      await first.text();
    } finally {
      for (const end of enders) end();
      await s.close();
    }
  }, 15000);
});
