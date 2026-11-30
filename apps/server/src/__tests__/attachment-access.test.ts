import { describe, it, expect } from "vitest";
import { createTestHarness, type TestHarness } from "./harness.js";
import { MemoryObjectStore } from "../storage/memory.js";
import type { ObjectStore } from "../storage/object-store.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const PNG_1PX = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

interface S {
  h: TestHarness;
  store: MemoryObjectStore;
  token: string;
  userId: string;
  deviceId: string;
}

async function setup(): Promise<S> {
  const store = new MemoryObjectStore();
  const h = createTestHarness({ objectStore: store });
  const login = await h.loginNative();
  return { h, store, token: login.accessToken, userId: login.userId, deviceId: login.deviceId };
}

async function upload(s: S, bytes: Uint8Array, kind: "image" | "document", mimeType: string, filename: string) {
  const pre = await s.h.request("POST", "/api/attachments/presign", {
    body: { kind, filename, mimeType, sizeBytes: bytes.length },
    token: s.token,
  });
  expect(pre.status).toBe(201);
  const preBody = jb<{ attachmentId: string; stagingKey: string }>()(await pre.json());
  s.store.simulateUpload(preBody.stagingKey, bytes, mimeType);
  const complete = await s.h.request("POST", `/api/attachments/${preBody.attachmentId}/complete`, { token: s.token });
  expect(complete.status).toBe(200);
  return preBody.attachmentId;
}

function linkToConversation(s: S, attId: string, convType: "chat" | "selection", expiresAt: number | null, convId = `conv-${Math.random()}`) {
  const now = s.h.clock.now();
  const msgId = `msg-${Math.random()}`;
  s.h.db
    .prepare(
      `INSERT INTO conversations (id, user_id, type, expires_at, version, updated_at, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(convId, s.userId, convType, expiresAt, now, now);
  s.h.db
    .prepare(
      `INSERT INTO messages (id, conversation_id, user_id, role, status, content_markdown, version, created_at, updated_at)
       VALUES (?, ?, ?, 'user', 'done', 'x', 1, ?, ?)`,
    )
    .run(msgId, convId, s.userId, now, now);
  s.h.db.prepare("INSERT INTO message_attachments (message_id, attachment_id, position) VALUES (?, ?, 0)").run(msgId, attId);
  return { convId, msgId };
}

async function getUrl(s: S, attId: string, token = s.token) {
  const res = await s.h.request("GET", `/api/attachments/${attId}/url`, { token });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as { url?: string; expiresAt?: number } };
}

function contentPath(url: string): string {
  return new URL(url).pathname + new URL(url).search;
}

describe("attachment access + signed content (item B)", () => {
  it("a) expired-selection-only reference: GET /:id → 410 without extractedText; /url → 410", async () => {
    const s = await setup();
    const txt = new TextEncoder().encode("secret text");
    const attId = await upload(s, txt, "document", "text/plain", "n.txt");
    const now = s.h.clock.now();
    linkToConversation(s, attId, "selection", now - 1000); // already expired, not yet swept
    const get = await s.h.request("GET", `/api/attachments/${attId}`, { token: s.token });
    expect(get.status).toBe(410);
    const body = (await get.text()) as string;
    expect(body).not.toContain("secret text");
    expect(body).not.toContain("extractedText");
    const url = await getUrl(s, attId);
    expect(url.status).toBe(410);
  });

  it("b) selection expiring in 500ms caps expiresAt; content 200 before, 403 at expiry; 1ms→200/capAt, 0→410", async () => {
    const s = await setup();
    const attId = await upload(s, PNG_1PX, "image", "image/png", "p.png");
    const t0 = s.h.clock.now();
    linkToConversation(s, attId, "selection", t0 + 500);

    const r = await getUrl(s, attId);
    expect(r.status).toBe(200);
    expect(r.json.expiresAt).toBe(t0 + 500);
    const expParam = new URL(r.json.url!).searchParams.get("exp");
    expect(Number(expParam)).toBe(t0 + 500);

    // content at expiresAt - 1 → 200
    s.h.clock.set(t0 + 499);
    const ok = await s.h.request("GET", contentPath(r.json.url!));
    expect(ok.status).toBe(200);
    // at expiresAt → 403
    s.h.clock.set(t0 + 500);
    const gone = await s.h.request("GET", contentPath(r.json.url!));
    expect(gone.status).toBe(403);

    // issue a fresh URL with 1ms remaining → expiresAt === capAt
    const t1 = t0 + 499;
    s.h.clock.set(t1);
    const r2 = await getUrl(s, attId);
    expect(r2.status).toBe(200);
    expect(r2.json.expiresAt).toBe(t0 + 500);
    // 0 remaining → 410
    s.h.clock.set(t0 + 500);
    const r3 = await getUrl(s, attId);
    expect(r3.status).toBe(410);
  });

  it("c) live chat ref + expired selection ref → /url 200 expiresAt = now + 5min", async () => {
    const s = await setup();
    const attId = await upload(s, PNG_1PX, "image", "image/png", "p.png");
    const now = s.h.clock.now();
    linkToConversation(s, attId, "chat", null);
    linkToConversation(s, attId, "selection", now - 1000);
    const r = await getUrl(s, attId);
    expect(r.status).toBe(200);
    expect(r.json.expiresAt).toBe(now + 300_000);
  });

  it("d) real download through /url → content: exact bytes + security headers (document and image)", async () => {
    const s = await setup();
    const txt = new TextEncoder().encode("download me");
    const docId = await upload(s, txt, "document", "text/plain", "notes.txt");
    const imgId = await upload(s, PNG_1PX, "image", "image/png", "pix.png");

    for (const [attId, bytes, mime] of [
      [docId, txt, "text/plain; charset=utf-8"],
      [imgId, PNG_1PX, "image/png"],
    ] as const) {
      const r = await getUrl(s, attId);
      expect(r.status).toBe(200);
      const res = await s.h.request("GET", contentPath(r.json.url!));
      expect(res.status).toBe(200);
      const got = new Uint8Array(await res.arrayBuffer());
      expect(Buffer.from(got).equals(Buffer.from(bytes))).toBe(true);
      expect(res.headers.get("content-disposition")?.startsWith("attachment;")).toBe(true);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(res.headers.get("content-type")).toBe(mime);
      expect(res.headers.get("content-length")).toBe(String(bytes.length));
    }
  });

  it("e) tampered/sig-mismatch → 403; revoked device → 401; disabled user → 401; deleted attachment → 404", async () => {
    const s = await setup();
    const attId = await upload(s, PNG_1PX, "image", "image/png", "p.png");
    const r = await getUrl(s, attId);
    const url = new URL(r.json.url!);

    // tampered sig
    const u1 = new URL(url);
    u1.searchParams.set("sig", "0".repeat(64));
    expect((await s.h.request("GET", u1.pathname + u1.search)).status).toBe(403);

    // sig valid for another attachment id (same user) → mismatch on this one
    const otherId = await upload(s, PNG_1PX, "image", "image/png", "p2.png");
    const r2 = await getUrl(s, otherId);
    const otherUrl = new URL(r2.json.url!);
    const u2 = new URL(url);
    u2.searchParams.set("sig", otherUrl.searchParams.get("sig")!);
    expect((await s.h.request("GET", u2.pathname + u2.search)).status).toBe(403);

    // malformed shape
    expect((await s.h.request("GET", `/api/attachments/${attId}/content`)).status).toBe(403);

    // device revoked after URL issued
    const now = s.h.clock.now();
    s.h.db.prepare("UPDATE device_sessions SET revoked_at = ? WHERE id = ?").run(now, s.deviceId);
    expect((await s.h.request("GET", contentPath(r.json.url!))).status).toBe(401);
    s.h.db.prepare("UPDATE device_sessions SET revoked_at = NULL WHERE id = ?").run(s.deviceId);

    // user disabled
    s.h.db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(now, s.userId);
    expect((await s.h.request("GET", contentPath(r.json.url!))).status).toBe(401);
    s.h.db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(s.userId);

    // attachment deleted after URL issued
    s.h.db.prepare("UPDATE attachments SET status = 'deleted' WHERE id = ?").run(attId);
    expect((await s.h.request("GET", contentPath(r.json.url!))).status).toBe(404);
  });

  it("content concurrency gate: 3 paused reads for one user + 4th → 429", async () => {
    const inner = new MemoryObjectStore();
    let resolveGate: (() => void) | null = null;
    const gate = new Promise<void>((r) => (resolveGate = r));
    let paused = false;
    const pausable = {
      getObject: async (key: string, o: { maxBytes: number; signal?: AbortSignal }) => {
        if (paused) await gate;
        return inner.getObject(key, o);
      },
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      putObject: inner.putObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
    };
    const h = createTestHarness({ objectStore: pausable as never });
    const login = await h.loginNative();
    const s: S = { h, store: inner, token: login.accessToken, userId: login.userId, deviceId: login.deviceId };
    const attId = await upload(s, PNG_1PX, "image", "image/png", "p.png");
    const r = await getUrl(s, attId);
    const path = contentPath(r.json.url!);
    paused = true;
    const p1 = h.request("GET", path);
    const p2 = h.request("GET", path);
    const p3 = h.request("GET", path);
    await new Promise((r2) => setTimeout(r2, 50));
    const p4 = await h.request("GET", path);
    expect(p4.status).toBe(429);
    resolveGate!();
    const results = await Promise.all([p1, p2, p3]);
    for (const res of results) expect(res.status).toBe(200);
  });
});

/** MemoryObjectStore wrapper whose getObject waits on a test-controlled gate (copied from proxy-prep tests). */
function pausableStore(inner: MemoryObjectStore) {
  let getCount = 0;
  let gateOpen = true;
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
    waitForEnter(): Promise<void> {
      if (getCount > 0) return Promise.resolve();
      return new Promise((r) => (enteredResolve = r));
    },
    pause() {
      gateOpen = false;
      getCount = 0;
    },
    open() {
      gateOpen = true;
      const ws = waiters;
      waiters = [];
      for (const w of ws) w();
    },
  };
}

async function setupWith(store: ObjectStore): Promise<S> {
  const h = createTestHarness({ objectStore: store });
  const login = await h.loginNative();
  return { h, store: new MemoryObjectStore(), token: login.accessToken, userId: login.userId, deviceId: login.deviceId };
}

describe("complete receipt live-access + /content pre-send recheck", () => {
  it("complete receipts pass the live-access check: replay 200 before expiry, 410 after", async () => {
    const s = await setup();
    const txt = new TextEncoder().encode("the extracted secret string");
    const pre = await s.h.request("POST", "/api/attachments/presign", {
      body: { kind: "document", filename: "n.txt", mimeType: "text/plain", sizeBytes: txt.length },
      token: s.token,
    });
    expect(pre.status).toBe(201);
    const preBody = jb<{ attachmentId: string; stagingKey: string }>()(await pre.json());
    s.store.simulateUpload(preBody.stagingKey, txt, "text/plain");

    const first = await s.h.request("POST", `/api/attachments/${preBody.attachmentId}/complete`, { token: s.token });
    expect(first.status).toBe(200);
    const firstBody = jb<{ attachment: { extractedText?: string; status: string } }>()(await first.json());
    expect(firstBody.attachment.status).toBe("ready");
    expect(firstBody.attachment.extractedText).toContain("the extracted secret string");

    const now = s.h.clock.now();
    linkToConversation(s, preBody.attachmentId, "selection", now + 60_000, "sel-conv");

    const replay = await s.h.request("POST", `/api/attachments/${preBody.attachmentId}/complete`, { token: s.token });
    expect(replay.status).toBe(200);

    s.h.clock.advance(61_000); // past expires_at, no cleanup sweep
    const expired = await s.h.request("POST", `/api/attachments/${preBody.attachmentId}/complete`, { token: s.token });
    expect(expired.status).toBe(410);
    const raw = await expired.text();
    expect(jb<{ error: { code: string } }>()(JSON.parse(raw)).error.code).toBe("selection_expired");
    expect(raw).not.toContain("extractedText");
    expect(raw).not.toContain("the extracted secret string");
  });

  async function contentRecheckCase(
    mutate: (s: S) => Promise<void> | void,
    expectedStatus: number,
    opts: { linkSelection?: boolean } = {},
  ) {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await setupWith(p.store);
    // rebind store reference so upload() writes into the same inner store
    const realS: S = { ...s, store: inner };
    const txt = new TextEncoder().encode("file-bytes-must-not-leak");
    const attId = await upload(realS, txt, "document", "text/plain", "n.txt");
    // mint the URL while unreferenced → exp = now+5min uncapped; the selection link added
    // afterwards must NOT clamp it, or the expiry and the URL exp would coincide
    const urlRes = await getUrl(realS, attId);
    expect(urlRes.status).toBe(200);
    const path = contentPath(urlRes.json.url!);
    if (opts.linkSelection) {
      const now = realS.h.clock.now();
      linkToConversation(realS, attId, "selection", now + 30_000, `sel-content-${Math.random()}`);
    }
    p.pause();
    const promise = realS.h.request("GET", path);
    await p.waitForEnter();
    await mutate(realS);
    p.open();
    const res = await promise;
    const raw = await res.text();
    expect(res.status).toBe(expectedStatus);
    if (expectedStatus !== 200) {
      expect(raw).not.toContain("file-bytes-must-not-leak");
    }
    return { res, raw };
  }

  it("content: selection expires during the object read → 410, bytes not sent", async () => {
    await contentRecheckCase((s) => s.h.clock.advance(31_000), 410, { linkSelection: true });
  });

  it("content: device revoked during the object read → 401, bytes not sent", async () => {
    await contentRecheckCase(async (s) => {
      const other = await s.h.loginNative();
      const del = await s.h.request("DELETE", `/api/auth/devices/${s.deviceId}`, { token: other.accessToken });
      expect(del.status).toBe(204);
    }, 401);
  });

  it("content: attachment marked deleted during the object read → 404, bytes not sent", async () => {
    await contentRecheckCase((s) => {
      s.h.db.prepare("UPDATE attachments SET status = 'deleted' WHERE user_id = ?").run(s.userId);
    }, 404);
  });

  it("content: clock passes the URL exp during the object read → 403, bytes not sent", async () => {
    await contentRecheckCase((s) => s.h.clock.advance(5 * 60_000 + 1), 403);
  });

  it("content: control case → 200 with attachment disposition + nosniff", async () => {
    const inner = new MemoryObjectStore();
    const p = pausableStore(inner);
    const s = await setupWith(p.store);
    const realS: S = { ...s, store: inner };
    const txt = new TextEncoder().encode("file-bytes-must-not-leak");
    const attId = await upload(realS, txt, "document", "text/plain", "n.txt");
    const urlRes = await getUrl(realS, attId);
    expect(urlRes.status).toBe(200);
    p.pause();
    const promise = realS.h.request("GET", contentPath(urlRes.json.url!));
    await p.waitForEnter();
    p.open();
    const res = await promise;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.text()).toBe("file-bytes-must-not-leak");
  });
});
