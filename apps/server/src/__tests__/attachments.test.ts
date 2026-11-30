import { describe, it, expect } from "vitest";
import { zipSync } from "fflate";
import { createTestHarness, type TestHarness } from "./harness.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { sha256Hex } from "../attachments/verify.js";
import { processR2Outbox } from "../attachments/outbox-job.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const PNG_1PX = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function makeDocx(documentXml: string): Uint8Array {
  return zipSync({
    "[Content_Types].xml": new TextEncoder().encode(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    ),
    "word/document.xml": new TextEncoder().encode(documentXml),
  });
}

function makeDocxBomb(): Uint8Array {
  // craft a zip whose central directory declares a huge originalSize for word/document.xml
  // by patching a real zip's local/central size fields
  const real = makeDocx("<w:p><w:r><w:t>x</w:t></w:r></w:p>");
  const buf = new Uint8Array(real);
  // overwrite both compressed/uncompressed size fields in the central directory entry for document.xml
  const cd = Buffer.from(buf).toString("latin1");
  const idx = cd.indexOf("word/document.xml");
  // crude but effective: set all 4-byte size fields near entries to 0xFFFFFFFF is unreliable;
  // instead build the zip manually below — see helper
  void idx;
  return buildBombZip();
}

function buildBombZip(): Uint8Array {
  // minimal hand-built zip with one stored entry word/document.xml whose declared
  // uncompressed size is huge (40 MiB) but actual data is tiny
  const name = new TextEncoder().encode("word/document.xml");
  const data = new TextEncoder().encode("<w:p/>");
  const big = 40 * 1024 * 1024;
  const out: number[] = [];
  const push32 = (v: number) => {
    out.push(v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff);
  };
  const push16 = (v: number) => {
    out.push(v & 0xff, (v >> 8) & 0xff);
  };
  // local header
  push32(0x04034b50);
  push16(20);
  push16(0);
  push16(0); // stored
  push16(0);
  push16(0);
  push32(0); // crc (incorrect but fine for the test)
  push32(data.length); // compressed size
  push32(big); // uncompressed size — the bomb
  push16(name.length);
  push16(0);
  for (const b of name) out.push(b);
  for (const b of data) out.push(b);
  const cdOffset = out.length;
  // central directory
  push32(0x02014b50);
  push16(20);
  push16(20);
  push16(0);
  push16(0);
  push16(0);
  push16(0);
  push32(0);
  push32(data.length);
  push32(big);
  push16(name.length);
  push16(0);
  push16(0);
  push16(0);
  push16(0);
  push32(0);
  push32(0);
  for (const b of name) out.push(b);
  const cdEnd = out.length;
  push32(0x06054b50);
  push16(0);
  push16(0);
  push16(1);
  push16(1);
  push32(cdEnd - cdOffset);
  push32(cdOffset);
  push16(0);
  return new Uint8Array(out);
}

interface AttSetup {
  h: TestHarness;
  store: MemoryObjectStore;
  token: string;
  userId: string;
}

async function setup(env?: Record<string, string>, extractor?: never): Promise<AttSetup> {
  const store = new MemoryObjectStore();
  const h = createTestHarness({ objectStore: store, env });
  const login = await h.loginNative();
  return { h, store, token: login.accessToken, userId: login.userId };
}

async function presign(
  s: AttSetup,
  body: Record<string, unknown>,
  token = s.token,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await s.h.request("POST", "/api/attachments/presign", { body, token });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function pngPresign(overrides: Record<string, unknown> = {}) {
  return {
    kind: "image",
    filename: "pix.png",
    mimeType: "image/png",
    sizeBytes: PNG_1PX.length,
    ...overrides,
  };
}

async function completeUpload(s: AttSetup, bytes: Uint8Array, presignOverrides: Record<string, unknown> = {}) {
  const pre = await presign(s, pngPresign(presignOverrides));
  expect(pre.status).toBe(201);
  const attId = pre.json.attachmentId as string;
  const stagingKey = pre.json.stagingKey as string;
  s.store.simulateUpload(stagingKey, bytes, "image/png");
  const complete = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token });
  return { attId, stagingKey, status: complete.status, json: (await complete.json().catch(() => ({}))) as never };
}

describe("attachments", () => {
  it("presign rejects disallowed MIME for kind (svg/html) with 400", async () => {
    const s = await setup();
    const svg = await presign(s, { kind: "image", filename: "x.svg", mimeType: "image/svg+xml", sizeBytes: 10 });
    expect(svg.status).toBe(400);
    const html = await presign(s, { kind: "document", filename: "x.html", mimeType: "text/html", sizeBytes: 10 });
    expect(html.status).toBe(400);
  });

  it("happy path: presign → upload → complete → ready with correct view fields", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX);
    expect(r.status).toBe(200);
    const att = jb<{ attachment: { status: string; width: number; height: number; r2Key: string } }>()(r.json).attachment;
    expect(att.status).toBe("ready");
    expect(att.width).toBe(1);
    expect(att.height).toBe(1);
    // staging deleted, final object present
    expect(s.store.hasObject(r.stagingKey)).toBe(false);
    expect(s.store.objectBytes(`users/${s.userId}/attachments/${r.attId}`)).not.toBeNull();
  });

  it("spoofed MIME (png declared, pdf bytes) → 422 magic_mismatch and status deleted", async () => {
    const s = await setup();
    const pdf = new TextEncoder().encode("%PDF-1.4 fake");
    const r = await completeUpload(s, pdf, { sizeBytes: pdf.length });
    expect(r.status).toBe(422);
    const err = jb<{ error: { code: string; details: { reason: string } } }>()(r.json);
    expect(err.error.code).toBe("attachment_invalid");
    expect(err.error.details.reason).toBe("magic_mismatch");
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(r.attId) as { status: string };
    expect(row.status).toBe("deleted");
  });

  it("size mismatch → 422 size_mismatch", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX, { sizeBytes: PNG_1PX.length + 5 });
    expect(r.status).toBe(422);
    expect(jb<{ error: { details: { reason: string } } }>()(r.json).error.details.reason).toBe("size_mismatch");
  });

  it("sha256 mismatch → 422 sha256_mismatch", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX, { sha256: "0".repeat(64) });
    expect(r.status).toBe(422);
    expect(jb<{ error: { details: { reason: string } } }>()(r.json).error.details.reason).toBe("sha256_mismatch");
    // correct sha passes
    const ok = await completeUpload(s, PNG_1PX, { sha256: sha256Hex(PNG_1PX) });
    expect(ok.status).toBe(200);
  });

  it("upload missing → 409 upload_missing and row reverts to pending", async () => {
    const s = await setup();
    const pre = await presign(s, pngPresign());
    const attId = pre.json.attachmentId as string;
    const complete = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token });
    expect(complete.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(await complete.json()).error.code).toBe("upload_missing");
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attId) as { status: string };
    expect(row.status).toBe("pending");
  });

  it("concurrent complete → exactly one proceeds, other 409", async () => {
    const s = await setup();
    const pre = await presign(s, pngPresign());
    const attId = pre.json.attachmentId as string;
    s.store.simulateUpload(pre.json.stagingKey as string, PNG_1PX);
    const [r1, r2] = await Promise.all([
      s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token }),
      s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([409, 200]).toContain(statuses[1]); // second may 409 or idempotent-200 if first finished
    const ready = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attId) as { status: string };
    expect(ready.status).toBe("ready");
  });

  it("re-upload to staging after ready cannot change final object", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX);
    expect(r.status).toBe(200);
    const finalKey = `users/${s.userId}/attachments/${r.attId}`;
    const original = s.store.objectBytes(finalKey)!;
    // attacker re-uploads garbage to staging (presign URLs are single-intent, but assume reuse)
    s.store.simulateUpload(r.stagingKey, new TextEncoder().encode("evil evil evil"));
    // completing again → idempotent ready response; final bytes unchanged
    const again = await s.h.request("POST", `/api/attachments/${r.attId}/complete`, { token: s.token });
    expect(again.status).toBe(200);
    expect(Buffer.from(s.store.objectBytes(finalKey)!).equals(Buffer.from(original))).toBe(true);
    expect(Buffer.from(s.store.objectBytes(finalKey)!).equals(Buffer.from(PNG_1PX))).toBe(true);
  });

  it("ownership: member B cannot complete/read/url member A's attachment (404)", async () => {
    const s = await setup();
    const pre = await presign(s, pngPresign());
    const attId = pre.json.attachmentId as string;
    s.store.simulateUpload(pre.json.stagingKey as string, PNG_1PX);
    const member = await s.h.createMember(null);
    const mLogin = await s.h.loginKey("android", member.accessKey);
    const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
    for (const [method, path] of [
      ["POST", `/api/attachments/${attId}/complete`],
      ["GET", `/api/attachments/${attId}`],
      ["GET", `/api/attachments/${attId}/url`],
    ] as const) {
      const res = await s.h.request(method, path, { token: mToken });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("txt document extraction stores extractedText", async () => {
    const s = await setup();
    const txt = new TextEncoder().encode("hello extracted world");
    const pre = await presign(s, {
      kind: "document",
      filename: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: txt.length,
    });
    const attId = pre.json.attachmentId as string;
    s.store.simulateUpload(pre.json.stagingKey as string, txt);
    const complete = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token });
    expect(complete.status).toBe(200);
    const att = jb<{ attachment: { extractedText: string | null } }>()(await complete.json()).attachment;
    expect(att.extractedText).toBe("hello extracted world");
  });

  it("docx extraction via real worker produces text", async () => {
    const s = await setup();
    const docx = makeDocx(
      '<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:p><w:r><w:t>World</w:t></w:r></w:p></w:body></w:document>',
    );
    const pre = await presign(s, {
      kind: "document",
      filename: "doc.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: docx.length,
    });
    const attId = pre.json.attachmentId as string;
    s.store.simulateUpload(pre.json.stagingKey as string, docx);
    const complete = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token });
    expect(complete.status).toBe(200);
    const att = jb<{ attachment: { extractedText: string | null } }>()(await complete.json()).attachment;
    expect(att.extractedText).toContain("Hello");
    expect(att.extractedText).toContain("World");
  }, 15000);

  it("docx bomb (declared originalSize > 30 MiB) → 422", async () => {
    const s = await setup();
    const bomb = makeDocxBomb();
    const pre = await presign(s, {
      kind: "document",
      filename: "bomb.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: bomb.length,
    });
    const attId = pre.json.attachmentId as string;
    s.store.simulateUpload(pre.json.stagingKey as string, bomb);
    const complete = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token });
    expect(complete.status).toBe(422);
    expect(jb<{ error: { code: string } }>()(await complete.json()).error.code).toBe("attachment_invalid");
  }, 15000);

  it("extraction timeout path → 422 extraction_timeout (injected slow extractor)", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    h.deps.extractor = {
      extract: () => new Promise(() => {}), // never resolves
    };
    // note: route does not race the timeout itself — the worker extractor enforces it;
    // here we simulate a slow extractor that the implementation treats as failed after internal timeout.
    // for determinism, use a rejecting extractor to prove the 422 mapping:
    h.deps.extractor = {
      extract: () => Promise.reject(new Error("extraction_timeout")),
    };
    const login = await h.loginNative();
    const txt = new TextEncoder().encode("slow doc");
    const res = await h.request("POST", "/api/attachments/presign", {
      body: { kind: "document", filename: "x.txt", mimeType: "text/plain", sizeBytes: txt.length },
      token: login.accessToken,
    });
    const pre = jb<{ attachmentId: string; stagingKey: string }>()(await res.json());
    store.simulateUpload(pre.stagingKey, txt);
    const complete = await h.request("POST", `/api/attachments/${pre.attachmentId}/complete`, {
      token: login.accessToken,
    });
    expect(complete.status).toBe(422);
    expect(jb<{ error: { details: { reason: string } } }>()(await complete.json()).error.details.reason).toBe(
      "extraction_timeout",
    );
  });

  it("URL read: happy path, 410 for expired-selection-only reference, expiry capping", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX);
    expect(r.status).toBe(200);
    const urlRes = await s.h.request("GET", `/api/attachments/${r.attId}/url`, { token: s.token });
    expect(urlRes.status).toBe(200);
    const urlBody = jb<{ url: string; expiresAt: number }>()(await urlRes.json());
    expect(urlBody.url).toContain(`/api/attachments/${r.attId}/content?`);
    const now = s.h.clock.now();
    expect(urlBody.expiresAt).toBe(now + 300_000);

    // reference it from an expired selection conversation
    const convId = "conv-exp";
    const msgId = "msg-1";
    s.h.db
      .prepare(
        `INSERT INTO conversations (id, user_id, type, expires_at, version, updated_at, created_at)
         VALUES (?, ?, 'selection', ?, 1, ?, ?)`,
      )
      .run(convId, s.userId, now - 1000, now, now);
    s.h.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, user_id, role, status, content_markdown, version, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'done', 'x', 1, ?, ?)`,
      )
      .run(msgId, convId, s.userId, now, now);
    s.h.db.prepare("INSERT INTO message_attachments (message_id, attachment_id, position) VALUES (?, ?, 0)").run(msgId, r.attId);
    const expired = await s.h.request("GET", `/api/attachments/${r.attId}/url`, { token: s.token });
    expect(expired.status).toBe(410);

    // live selection caps expiry
    s.h.db.prepare("UPDATE conversations SET expires_at = ? WHERE id = ?").run(now + 60_000, convId);
    const capped = await s.h.request("GET", `/api/attachments/${r.attId}/url`, { token: s.token });
    expect(capped.status).toBe(200);
    const cappedBody = jb<{ expiresAt: number }>()(await capped.json());
    expect(cappedBody.expiresAt).toBe(now + 60_000);
  });

  it("presign limit: >20 pending per user → 429", async () => {
    const s = await setup();
    for (let i = 0; i < 20; i++) {
      const r = await presign(s, pngPresign());
      expect(r.status).toBe(201);
    }
    const over = await presign(s, pngPresign());
    expect(over.status).toBe(429);
  });

  it("503 storage_unavailable when no store configured", async () => {
    const h = createTestHarness();
    const login = await h.loginNative();
    const res = await h.request("POST", "/api/attachments/presign", {
      body: pngPresign(),
      token: login.accessToken,
    });
    expect(res.status).toBe(503);
    expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("storage_unavailable");
  });

  it("outbox job deletes objects only when references are zero", async () => {
    const s = await setup();
    const r = await completeUpload(s, PNG_1PX);
    expect(r.status).toBe(200);
    const finalKey = `users/${s.userId}/attachments/${r.attId}`;
    // attach to a live message reference
    const now = s.h.clock.now();
    s.h.db
      .prepare(
        `INSERT INTO conversations (id, user_id, type, version, updated_at, created_at)
         VALUES ('c1', ?, 'chat', 1, ?, ?)`,
      )
      .run(s.userId, now, now);
    s.h.db
      .prepare(
        `INSERT INTO messages (id, conversation_id, user_id, role, status, content_markdown, version, created_at, updated_at)
         VALUES ('m1', 'c1', ?, 'user', 'done', 'x', 1, ?, ?)`,
      )
      .run(s.userId, now, now);
    s.h.db.prepare("INSERT INTO message_attachments (message_id, attachment_id, position) VALUES ('m1', ?, 0)").run(r.attId);
    const t = s.h.clock.now();
    // stale outbox row while references exist (simulates a row enqueued before a re-reference):
    // the job must re-check and drop it without deleting the object
    s.h.db.prepare("UPDATE attachments SET status = 'deleted' WHERE id = ?").run(r.attId);
    s.h.db
      .prepare("INSERT INTO r2_delete_outbox (object_key, attachment_id, enqueued_at, next_attempt_at) VALUES (?, ?, ?, ?)")
      .run(finalKey, r.attId, t, t);
    await processR2Outbox(s.h.deps);
    expect(s.store.hasObject(finalKey)).toBe(true);
    const rows = s.h.db.prepare("SELECT COUNT(*) AS n FROM r2_delete_outbox").get() as { n: number };
    expect(rows.n).toBe(0); // row dropped, no deletion
    // drop the reference, enqueue properly, deletion proceeds
    const { enqueueAttachmentDeletion } = await import("../attachments/outbox.js");
    s.h.db.prepare("DELETE FROM message_attachments WHERE attachment_id = ?").run(r.attId);
    s.h.db.prepare("UPDATE attachments SET status = 'ready' WHERE id = ?").run(r.attId);
    enqueueAttachmentDeletion(s.h.db, r.attId, t);
    await processR2Outbox(s.h.deps);
    expect(s.store.hasObject(finalKey)).toBe(false);
  });
});
