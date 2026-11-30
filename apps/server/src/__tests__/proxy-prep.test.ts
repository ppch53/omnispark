import { describe, it, expect } from "vitest";
import type http from "node:http";
import { createTestHarness, type TestHarness } from "./harness.js";
import { createFakeUpstream, createTestOutbound, insertProvider, parseSseBody, type FakeUpstream } from "./upstream.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { aesGcmEncrypt } from "../lib/crypto.js";
import type { OutboundClient } from "../deps.js";
import type { ObjectStore } from "../storage/object-store.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** MemoryObjectStore wrapper whose getObject waits on a test-controlled gate and rejects on signal abort. */
function pausableStore(inner: MemoryObjectStore) {
  let getCount = 0;
  let gateOpen = false;
  let waiters: (() => void)[] = [];
  let enteredResolve: (() => void) | null = null;
  const store: ObjectStore = {
    presignPut: inner.presignPut.bind(inner),
    presignGet: inner.presignGet.bind(inner),
    putObject: inner.putObject.bind(inner),
    deleteObject: inner.deleteObject.bind(inner),
    listObjects: inner.listObjects.bind(inner),
    getObject: (key: string, o: { maxBytes: number; signal?: AbortSignal }) =>
      new Promise((resolve, reject) => {
        getCount++;
        enteredResolve?.();
        const go = () => inner.getObject(key, o).then(resolve, reject);
        if (o.signal) {
          o.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }
        if (gateOpen) go();
        else waiters.push(go);
      }),
  };
  return {
    store,
    get getCount() {
      return getCount;
    },
    waitForEnter(): Promise<void> {
      if (getCount > 0) return Promise.resolve();
      return new Promise((r) => (enteredResolve = r));
    },
    open() {
      gateOpen = true;
      const ws = waiters;
      waiters = [];
      for (const w of ws) w();
    },
  };
}

interface Setup {
  h: TestHarness;
  upstream: FakeUpstream;
  inner: MemoryObjectStore;
  providerId: string;
  close(): Promise<void>;
}

async function baseSetup(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  store: ObjectStore,
  inner: MemoryObjectStore,
): Promise<Setup> {
  const upstream = await createFakeUpstream(handler);
  const h = createTestHarness({ outbound: createTestOutbound(upstream), objectStore: store });
  const providerId = "prov-1";
  const login = await h.loginNative();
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
    sharedWithMembers: 1,
    sharedModelIds: ["gpt-4o"],
  });
  return { h, upstream, inner, providerId, close: () => upstream.close() };
}

function insertReadyImage(h: TestHarness, inner: MemoryObjectStore, userId: string, attId: string, sizeBytes = PNG_1PX.length) {
  const r2Key = `users/${userId}/attachments/${attId}`;
  inner.simulateUpload(r2Key, new Uint8Array(PNG_1PX), "image/png");
  const now = h.clock.now();
  h.db.prepare(
    `INSERT INTO attachments (id, user_id, kind, status, filename, mime_type, declared_size, size_bytes, sha256, staging_key, r2_key, extracted_text, width, height, created_at, ready_at)
     VALUES (?, ?, 'image', 'ready', 'pix.png', 'image/png', ?, ?, NULL, ?, ?, NULL, 1, 1, ?, ?)`,
  ).run(attId, userId, sizeBytes, sizeBytes, `users/${userId}/uploads/${attId}`, r2Key, now, now);
  return attId;
}

function chatBody(providerId: string, attachmentIds: string[] = []) {
  return {
    providerId,
    modelId: "gpt-4o",
    messages: [{ role: "user", content: "hello", attachmentIds }],
  };
}

const okUpstream = (_req: http.IncomingMessage, res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  );
};

describe("proxy pre-stream revocation coverage (item A)", () => {
  it("a) device revoked while paused in image prep → 401, no upstream, no leaked stream", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const login = await s.h.loginNative();
      insertReadyImage(s.h, inner, login.userId, "att-1");
      const promise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: login.accessToken,
      });
      await p.waitForEnter();
      // revoke the device from another session of the same user
      const other = await s.h.loginNative();
      const del = await s.h.request("DELETE", `/api/auth/devices/${login.deviceId}`, { token: other.accessToken });
      expect(del.status).toBe(204);
      p.open();
      const res = await promise;
      expect(res.status).toBe(401);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("unauthorized");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("b) user disabled by admin while paused → 403 account_disabled", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mBody = jb<{ accessToken: string; deviceId: string }>()(await mLogin.json());
      insertReadyImage(s.h, inner, member.userId, "att-1");
      const promise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: mBody.accessToken,
      });
      await p.waitForEnter();
      const admin = await s.h.loginNative();
      const dis = await s.h.request("POST", `/api/admin/users/${member.userId}/disable`, { token: admin.accessToken });
      expect([200, 204]).toContain(dis.status);
      p.open();
      const res = await promise;
      expect(res.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("account_disabled");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("c) admin turns sharing off while paused → 403 model_not_allowed", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mBody = jb<{ accessToken: string }>()(await mLogin.json());
      insertReadyImage(s.h, inner, member.userId, "att-1");
      const promise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: mBody.accessToken,
      });
      await p.waitForEnter();
      s.h.db.prepare("UPDATE providers SET shared_with_members = 0 WHERE id = ?").run(s.providerId);
      p.open();
      const res = await promise;
      expect(res.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("model_not_allowed");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("d) admin removes model from sharedModelIds while paused → 403 model_not_allowed", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mBody = jb<{ accessToken: string }>()(await mLogin.json());
      insertReadyImage(s.h, inner, member.userId, "att-1");
      const promise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: mBody.accessToken,
      });
      await p.waitForEnter();
      s.h.db.prepare("UPDATE providers SET shared_model_ids_json = '[]' WHERE id = ?").run(s.providerId);
      p.open();
      const res = await promise;
      expect(res.status).toBe(403);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("model_not_allowed");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("e) image's only selection conversation expires while paused → 410 selection_expired", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const login = await s.h.loginNative();
      insertReadyImage(s.h, inner, login.userId, "att-1");
      const now = s.h.clock.now();
      s.h.db
        .prepare(
          `INSERT INTO conversations (id, user_id, type, expires_at, version, updated_at, created_at)
           VALUES ('conv-sel', ?, 'selection', ?, 1, ?, ?)`,
        )
        .run(login.userId, now + 60_000, now, now);
      s.h.db
        .prepare(
          `INSERT INTO messages (id, conversation_id, user_id, role, status, content_markdown, version, created_at, updated_at)
           VALUES ('msg-sel', 'conv-sel', ?, 'user', 'done', 'x', 1, ?, ?)`,
        )
        .run(login.userId, now, now);
      s.h.db.prepare("INSERT INTO message_attachments (message_id, attachment_id, position) VALUES ('msg-sel', 'att-1', 0)").run();
      const promise = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: login.accessToken,
      });
      await p.waitForEnter();
      s.h.clock.advance(61_000); // selection expires mid-prep
      p.open();
      const res = await promise;
      expect(res.status).toBe(410);
      expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("selection_expired");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("f) 9 distinct image ids → 413 too_many_images; declared total > 20 MiB → 413 image_bytes_exceeded; zero reads", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    p.open();
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const login = await s.h.loginNative();
      const ids: string[] = [];
      for (let i = 0; i < 9; i++) ids.push(insertReadyImage(s.h, inner, login.userId, `att-${i}`));
      const tooMany = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ids),
        token: login.accessToken,
      });
      expect(tooMany.status).toBe(413);
      expect(jb<{ error: { details: { reason: string } } }>()(await tooMany.json()).error.details.reason).toBe(
        "too_many_images",
      );
      expect(p.getCount).toBe(0);

      // two images whose declared sizes sum over 20 MiB
      insertReadyImage(s.h, inner, login.userId, "big-1", 12 * 1024 * 1024);
      insertReadyImage(s.h, inner, login.userId, "big-2", 9 * 1024 * 1024);
      const tooBig = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["big-1", "big-2"]),
        token: login.accessToken,
      });
      expect(tooBig.status).toBe(413);
      expect(jb<{ error: { details: { reason: string } } }>()(await tooBig.json()).error.details.reason).toBe(
        "image_bytes_exceeded",
      );
      expect(p.getCount).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("g) two paused preps same user + third request → 429 too_many_concurrent_requests", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await baseSetup(okUpstream, p.store, inner);
    try {
      const login = await s.h.loginNative();
      insertReadyImage(s.h, inner, login.userId, "att-1");
      const r1 = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: login.accessToken,
      });
      await p.waitForEnter();
      const r2 = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: login.accessToken,
      });
      // wait until both preps are inside getObject
      while (p.getCount < 2) await new Promise((r) => setTimeout(r, 5));
      const r3 = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: login.accessToken,
      });
      expect(r3.status).toBe(429);
      expect(jb<{ error: { code: string } }>()(await r3.json()).error.code).toBe("too_many_concurrent_requests");
      p.open();
      const [res1, res2] = await Promise.all([r1, r2]);
      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      await res1.text();
      await res2.text();
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("h) established stream survives sharing-off mid-stream; next request → 403", async () => {
    const slowUpstream = (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: null }] })}\n\n`);
      let i = 0;
      const iv = setInterval(() => {
        i++;
        if (i >= 3) {
          clearInterval(iv);
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          res.end();
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "x" }, finish_reason: null }] })}\n\n`);
        }
      }, 100);
      res.socket?.once("close", () => clearInterval(iv));
    };
    const inner = new MemoryObjectStore();
    const s = await baseSetup(slowUpstream, inner, inner);
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mBody = jb<{ accessToken: string }>()(await mLogin.json());
      const streaming = s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mBody.accessToken,
      });
      // wait for the upstream request, then turn sharing off mid-stream
      while (s.upstream.requests.length === 0) await new Promise((r) => setTimeout(r, 5));
      s.h.db.prepare("UPDATE providers SET shared_with_members = 0 WHERE id = ?").run(s.providerId);
      const res = await streaming;
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('"type":"done"');
      const next = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mBody.accessToken,
      });
      expect(next.status).toBe(403);
    } finally {
      await s.close();
    }
  }, 10_000);

  // the hook runs inside the PRE-STREAM hasCapacity call — simulating a change in the
  // window between the pre-stream checks and the in-stream dispatch
  function hookedOutbound(upstream: FakeUpstream, hook: () => void): OutboundClient {
    const base = createTestOutbound(upstream) as OutboundClient & Record<string, unknown>;
    const origHasCapacity = base.hasCapacity!.bind(base);
    let fired = false;
    return {
      ...base,
      hasCapacity: (userId: string) => {
        if (!fired) {
          fired = true;
          hook();
        }
        return origHasCapacity(userId);
      },
    } as OutboundClient;
  }

  async function hookedSetup(
    handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
    hook: (ctx: { h: TestHarness }) => void,
    opts: { withStore?: boolean } = {},
  ) {
    const upstream = await createFakeUpstream(handler);
    let hookFn = () => {};
    const h = createTestHarness({
      outbound: hookedOutbound(upstream, () => hookFn()),
      objectStore: opts.withStore ? new MemoryObjectStore() : null,
    });
    const providerId = "prov-1";
    const login = await h.loginNative();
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
      sharedWithMembers: 1,
      sharedModelIds: ["gpt-4o"],
    });
    hookFn = () => hook({ h });
    return { h, upstream, providerId, login, close: () => upstream.close() };
  }

  it("i) dispatch uses the LAST recheck's key + base URL", async () => {
    const s = await hookedSetup(okUpstream, ({ h }) => {
      const rotated = aesGcmEncrypt(
        h.deps.config.serverEncryptionKey,
        new TextEncoder().encode("sk-rotated"),
        "provider:prov-1",
      );
      h.db.prepare("UPDATE providers SET api_key_enc = ?, base_url = ? WHERE id = 'prov-1'").run(rotated, "http://rotated.test/v2");
    });
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.login.accessToken,
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('"type":"done"');
      expect(s.upstream.requests.length).toBe(1);
      expect(s.upstream.requests[0]!.headers.authorization).toBe("Bearer sk-rotated");
      expect(s.upstream.requests[0]!.url).toBe("/v2/chat/completions");
      expect(s.upstream.requests[0]!.headers.host).toContain("rotated.test");
    } finally {
      await s.close();
    }
  });

  it("j) attachment selection expires in the dispatch window → in-stream error aborted, no upstream", async () => {
    let storeRef!: MemoryObjectStore;
    const s = await hookedSetup(
      okUpstream,
      ({ h }) => {
        h.clock.advance(61_000);
      },
      { withStore: true },
    );
    storeRef = s.h.deps.objectStore as unknown as MemoryObjectStore;
    void storeRef;
    try {
      const inner = s.h.deps.objectStore as unknown as MemoryObjectStore;
      insertReadyImage(s.h, inner, s.login.userId, "att-1");
      const now = s.h.clock.now();
      s.h.db
        .prepare("INSERT INTO conversations (id, user_id, type, expires_at, version, updated_at, created_at) VALUES ('cv', ?, 'selection', ?, 1, ?, ?)")
        .run(s.login.userId, now + 30_000, now, now);
      s.h.db
        .prepare("INSERT INTO messages (id, conversation_id, user_id, role, status, content_markdown, version, created_at, updated_at) VALUES ('mv', 'cv', ?, 'user', 'done', 'x', 1, ?, ?)")
        .run(s.login.userId, now, now);
      s.h.db.prepare("INSERT INTO message_attachments (message_id, attachment_id, position) VALUES ('mv', 'att-1', 0)").run();
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId, ["att-1"]),
        token: s.login.accessToken,
      });
      expect(res.status).toBe(200);
      const events = parseSseBody(await res.text()).map((e) => e.json) as { type: string; code?: string }[];
      expect(events[0]!.type).toBe("start");
      const terminal = events[events.length - 1]!;
      expect(terminal.type).toBe("error");
      expect(terminal.code).toBe("aborted");
      expect(s.upstream.requests.length).toBe(0);
      expect(s.h.deps.streams.count()).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("k) sharing turned off in the dispatch window (member) → in-stream error model_not_allowed", async () => {
    const s = await hookedSetup(okUpstream, ({ h }) => {
      h.db.prepare("UPDATE providers SET shared_with_members = 0 WHERE id = 'prov-1'").run();
    });
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(res.status).toBe(200);
      const events = parseSseBody(await res.text()).map((e) => e.json) as { type: string; code?: string }[];
      const terminal = events[events.length - 1]!;
      expect(terminal.type).toBe("error");
      expect(terminal.code).toBe("model_not_allowed");
      expect(s.upstream.requests.length).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("l) base URL rotated to link-local in the dispatch window → in-stream error upstream_unavailable", async () => {
    const s = await hookedSetup(okUpstream, ({ h }) => {
      h.db.prepare("UPDATE providers SET base_url = 'https://169.254.169.254/v1' WHERE id = 'prov-1'").run();
    });
    try {
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: s.login.accessToken,
      });
      expect(res.status).toBe(200);
      const events = parseSseBody(await res.text()).map((e) => e.json) as { type: string; code?: string }[];
      const terminal = events[events.length - 1]!;
      expect(terminal.type).toBe("error");
      expect(terminal.code).toBe("upstream_unavailable");
      expect(s.upstream.requests.length).toBe(0);
    } finally {
      await s.close();
    }
  });

  it("m) owner switches to direct+clears key in the dispatch window (member) → in-stream error model_not_allowed", async () => {
    const s = await hookedSetup(okUpstream, ({ h }) => {
      h.db
        .prepare("UPDATE providers SET route_mode = 'direct', shared_with_members = 0, shared_model_ids_json = '[]', api_key_enc = NULL, api_key_hint = NULL WHERE id = 'prov-1'")
        .run();
    });
    try {
      const member = await s.h.createMember(null);
      const mLogin = await s.h.loginKey("android", member.accessKey);
      const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
      const res = await s.h.request("POST", "/api/proxy/chat/completions", {
        body: chatBody(s.providerId),
        token: mToken,
      });
      expect(res.status).toBe(200);
      const events = parseSseBody(await res.text()).map((e) => e.json) as { type: string; code?: string }[];
      const terminal = events[events.length - 1]!;
      expect(terminal.type).toBe("error");
      expect(terminal.code).toBe("model_not_allowed");
      expect(s.upstream.requests.length).toBe(0);
    } finally {
      await s.close();
    }
  });
});
