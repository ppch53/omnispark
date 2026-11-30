import { describe, it, expect } from "vitest";
import { createTestHarness, type TestHarness } from "./harness.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { sha256Hex } from "../attachments/verify.js";
import { processR2Outbox } from "../attachments/outbox-job.js";
import { enqueueAttachmentDeletion } from "../attachments/outbox.js";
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
}

async function setup(mem?: MemoryObjectStore, store?: ObjectStore): Promise<S> {
  const inner = mem ?? new MemoryObjectStore();
  const h = createTestHarness({ objectStore: store ?? inner });
  const login = await h.loginNative();
  return { h, store: inner, token: login.accessToken, userId: login.userId };
}

async function presignAndStage(s: S, bytes: Uint8Array, presignBody: Record<string, unknown> = {}) {
  const res = await s.h.request("POST", "/api/attachments/presign", {
    body: { kind: "image", filename: "p.png", mimeType: "image/png", sizeBytes: bytes.length, ...presignBody },
    token: s.token,
  });
  expect(res.status).toBe(201);
  const body = jb<{ attachmentId: string; stagingKey: string }>()(await res.json());
  s.store.simulateUpload(body.stagingKey, bytes, "image/png");
  return body;
}

async function complete(s: S, attId: string, body?: Record<string, unknown>) {
  const res = await s.h.request("POST", `/api/attachments/${attId}/complete`, { token: s.token, body });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, never> };
}

describe("complete retry-safety (item C)", () => {
  it("a) presign sha A + complete sha B → 400 sha256_declared_mismatch, still pending; complete without sha → 200", async () => {
    const s = await setup();
    const shaA = sha256Hex(PNG_1PX);
    const { attachmentId } = await presignAndStage(s, PNG_1PX, { sha256: shaA });
    const bad = await complete(s, attachmentId, { sha256: "f".repeat(64) });
    expect(bad.status).toBe(400);
    expect(jb<{ error: { details: { reason: string } } }>()(bad.json).error.details.reason).toBe("sha256_declared_mismatch");
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row.status).toBe("pending");
    const good = await complete(s, attachmentId);
    expect(good.status).toBe(200);
  });

  it("b) put throws → 500 row pending; staging replaced; complete without sha → 422 sha256_mismatch (bound digest)", async () => {
    const inner = new MemoryObjectStore();
    let failPut = true;
    const flaky: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      getObject: inner.getObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      putObject: async (key, bytes, o) => {
        if (failPut) throw new Error("store exploded");
        return inner.putObject(key, bytes, o);
      },
    };
    const s = await setup(inner, flaky);
    const shaX = sha256Hex(PNG_1PX);
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX);
    const first = await complete(s, attachmentId, { sha256: shaX });
    expect(first.status).toBe(500);
    const row = s.h.db.prepare("SELECT status, verifying_at, sha256 FROM attachments WHERE id = ?").get(attachmentId) as {
      status: string;
      verifying_at: number | null;
      sha256: string | null;
    };
    expect(row.status).toBe("pending");
    expect(row.verifying_at).toBeNull();
    expect(row.sha256).toBe(shaX); // bound digest survived the revert

    // replace staging with different bytes, stop failing puts
    failPut = false;
    const other = new Uint8Array([...PNG_1PX.slice(0, -1), 0x00]);
    inner.simulateUpload(stagingKey, other, "image/png");
    // size differs too — use same length trick: flip a byte inside the IDAT region instead
    const mutated = new Uint8Array(PNG_1PX);
    const flipIdx = mutated.length - 5;
    mutated[flipIdx] = (mutated[flipIdx]! ^ 0xff) & 0xff;
    inner.simulateUpload(stagingKey, mutated, "image/png");
    void other;
    const second = await complete(s, attachmentId);
    expect(second.status).toBe(422);
    expect(jb<{ error: { details: { reason: string } } }>()(second.json).error.details.reason).toBe("sha256_mismatch");
  });

  it("c) 'response lost': put writes then throws → retry recovers via 412 path → 200, bytes unchanged", async () => {
    const inner = new MemoryObjectStore();
    let writeThenThrow = true;
    const flaky: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      getObject: inner.getObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      putObject: async (key, bytes, o) => {
        if (writeThenThrow) {
          writeThenThrow = false;
          // write without the precondition, then simulate a lost response
          inner.simulateUpload(key, bytes, o.contentType);
          throw new Error("network lost after write");
        }
        return inner.putObject(key, bytes, o);
      },
    };
    const s = await setup(inner, flaky);
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX);
    const first = await complete(s, attachmentId);
    expect(first.status).toBe(500);
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row.status).toBe("pending");
    expect(inner.hasObject(stagingKey)).toBe(true); // staging still present

    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;
    const beforeBytes = inner.objectBytes(finalKey);
    expect(beforeBytes).not.toBeNull();
    const retry = await complete(s, attachmentId);
    expect(retry.status).toBe(200);
    const att = jb<{ attachment: { status: string } }>()(retry.json).attachment;
    expect(att.status).toBe("ready");
    expect(inner.hasObject(stagingKey)).toBe(false); // staging deleted
    expect(Buffer.from(inner.objectBytes(finalKey)!).equals(Buffer.from(beforeBytes!))).toBe(true);
  });

  it("d) interrupted before commit: fresh claim within lease → 409; after 120s → recovered from final → 200", async () => {
    const s = await setup();
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX);
    // simulate crash: verifying with a stale claim, final present, staging absent
    const now = s.h.clock.now();
    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;
    await s.store.putObject(finalKey, PNG_1PX, { contentType: "image/png" });
    await s.store.deleteObject(stagingKey);
    s.h.db
      .prepare("UPDATE attachments SET status = 'verifying', verifying_at = ?, verify_claim = 'stale' WHERE id = ?")
      .run(now, attachmentId);

    const early = await complete(s, attachmentId);
    expect(early.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(early.json).error.code).toBe("attachment_not_pending");

    s.h.clock.advance(121_000);
    const late = await complete(s, attachmentId);
    expect(late.status).toBe(200);
    const att = jb<{ attachment: { status: string; sizeBytes: number; sha256: string } }>()(late.json).attachment;
    expect(att.status).toBe("ready");
    expect(att.sizeBytes).toBe(PNG_1PX.length);
    const dbRow = s.h.db.prepare("SELECT sha256 FROM attachments WHERE id = ?").get(attachmentId) as { sha256: string };
    expect(dbRow.sha256).toBe(sha256Hex(PNG_1PX));
  });

  it("e) cleanup race: row marked deleted while frozen mid-put → 404, stays deleted, final key outboxed+processed", async () => {
    const inner = new MemoryObjectStore();
    let pausePut = false;
    let releasePut!: () => void;
    const putGate = new Promise<void>((r) => (releasePut = r));
    const pausable: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      getObject: inner.getObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      putObject: async (key, bytes, o) => {
        if (pausePut) await putGate;
        return inner.putObject(key, bytes, o);
      },
    };
    const s = await setup(inner, pausable);
    const { attachmentId } = await presignAndStage(s, PNG_1PX);
    pausePut = true;
    const pending = complete(s, attachmentId);
    await new Promise((r) => setTimeout(r, 30));
    // cleanup runs while the put is frozen: row is verifying with a stale verifying_at → marked deleted
    s.h.clock.advance(25 * 3600 * 1000);
    const { runExpiryCleanupTx } = await import("../sync/cleanup.js");
    runExpiryCleanupTx(s.h.deps);
    const mid = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(mid.status).toBe("deleted");
    releasePut();
    const res = await pending;
    expect(res.status).toBe(404);
    const after = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(after.status).toBe("deleted"); // never deleted → ready
    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;
    const outbox = s.h.db.prepare("SELECT object_key FROM r2_delete_outbox WHERE object_key = ?").all(finalKey) as {
      object_key: string;
    }[];
    expect(outbox.length).toBeGreaterThan(0);
    await processR2Outbox(s.h.deps);
    expect(inner.hasObject(finalKey)).toBe(false);
  });

  it("f) retry recovers frozen original despite tampered staging; no outbox for finalKey", async () => {
    const inner = new MemoryObjectStore();
    let writeThenThrow = true;
    const flaky: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      getObject: inner.getObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      putObject: async (key, bytes, o) => {
        if (writeThenThrow) {
          writeThenThrow = false;
          inner.simulateUpload(key, bytes, o.contentType);
          throw new Error("network lost after write");
        }
        return inner.putObject(key, bytes, o);
      },
    };
    const s = await setup(inner, flaky);
    const shaOrig = sha256Hex(PNG_1PX);
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX, { sha256: shaOrig });
    const first = await complete(s, attachmentId, { sha256: shaOrig });
    expect(first.status).toBe(500);
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row.status).toBe("pending");
    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;
    expect(inner.objectBytes(finalKey)).not.toBeNull(); // final present

    // overwrite staging with same-length tampered bytes
    const tampered = new Uint8Array(PNG_1PX);
    tampered[tampered.length - 5] = (tampered[tampered.length - 5]! ^ 0xff) & 0xff;
    inner.simulateUpload(stagingKey, tampered, "image/png");

    const retry = await complete(s, attachmentId, { sha256: shaOrig });
    expect(retry.status).toBe(200);
    const att = jb<{ attachment: { status: string } }>()(retry.json).attachment;
    expect(att.status).toBe("ready");
    expect(Buffer.from(inner.objectBytes(finalKey)!).equals(Buffer.from(PNG_1PX))).toBe(true);
    expect(inner.hasObject(stagingKey)).toBe(false);
    const outbox = s.h.db.prepare("SELECT object_key FROM r2_delete_outbox WHERE object_key = ?").all(finalKey);
    expect(outbox.length).toBe(0);
    const dbRow = s.h.db.prepare("SELECT sha256 FROM attachments WHERE id = ?").get(attachmentId) as { sha256: string };
    expect(dbRow.sha256).toBe(shaOrig);
  });

  it("f2) sha binding: retry with tampered declared sha → 400; without sha → 200 recovered", async () => {
    const inner = new MemoryObjectStore();
    let writeThenThrow = true;
    const flaky: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      getObject: inner.getObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      putObject: async (key, bytes, o) => {
        if (writeThenThrow) {
          writeThenThrow = false;
          inner.simulateUpload(key, bytes, o.contentType);
          throw new Error("network lost after write");
        }
        return inner.putObject(key, bytes, o);
      },
    };
    const s = await setup(inner, flaky);
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX);
    const first = await complete(s, attachmentId);
    expect(first.status).toBe(500);
    const shaOrig = sha256Hex(PNG_1PX);
    const bound = s.h.db.prepare("SELECT sha256 FROM attachments WHERE id = ?").get(attachmentId) as { sha256: string | null };
    expect(bound.sha256).toBe(shaOrig); // bound to sha(original) during the crashed attempt

    const tampered = new Uint8Array(PNG_1PX);
    tampered[tampered.length - 5] = (tampered[tampered.length - 5]! ^ 0xff) & 0xff;
    inner.simulateUpload(stagingKey, tampered, "image/png");

    const mismatch = await complete(s, attachmentId, { sha256: sha256Hex(tampered) });
    expect(mismatch.status).toBe(400);
    expect(jb<{ error: { details: { reason: string } } }>()(mismatch.json).error.details.reason).toBe("sha256_declared_mismatch");
    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;
    expect(Buffer.from(inner.objectBytes(finalKey)!).equals(Buffer.from(PNG_1PX))).toBe(true);
    expect(s.h.db.prepare("SELECT object_key FROM r2_delete_outbox").all().length).toBe(0);

    const good = await complete(s, attachmentId);
    expect(good.status).toBe(200);
    expect(Buffer.from(inner.objectBytes(finalKey)!).equals(Buffer.from(PNG_1PX))).toBe(true);
  });

  it("g) stale claim: A paused mid-read, B completes; A resumes tampered → 409, final intact", async () => {
    const inner = new MemoryObjectStore();
    let pauseRead = true;
    let releaseRead!: () => void;
    const readGate = new Promise<void>((r) => (releaseRead = r));
    let pauseKey: string | null = null;
    let tamperOnResume = false;
    const flaky: ObjectStore = {
      presignPut: inner.presignPut.bind(inner),
      presignGet: inner.presignGet.bind(inner),
      putObject: inner.putObject.bind(inner),
      deleteObject: inner.deleteObject.bind(inner),
      listObjects: inner.listObjects.bind(inner),
      getObject: async (key, o) => {
        if (pauseRead && pauseKey === key) {
          await readGate;
          if (tamperOnResume) {
            const tampered = new Uint8Array(PNG_1PX);
            tampered[tampered.length - 5] = (tampered[tampered.length - 5]! ^ 0xff) & 0xff;
            return { bytes: tampered, etag: "tampered" };
          }
        }
        return inner.getObject(key, o);
      },
    };
    const s = await setup(inner, flaky);
    const { attachmentId, stagingKey } = await presignAndStage(s, PNG_1PX);
    pauseKey = stagingKey; // only attempt A's staging read pauses — finalKey reads pass through
    const finalKey = `users/${s.userId}/attachments/${attachmentId}`;

    // attempt A pauses inside its staging getObject
    const aPromise = complete(s, attachmentId);
    await new Promise((r) => setTimeout(r, 50));
    // clock passes the 120 s lease; attempt B completes fully
    s.h.clock.advance(121_000);
    pauseRead = false;
    const b = await complete(s, attachmentId);
    expect(b.status).toBe(200);
    // release A with tampered bytes for its (already-started) read
    tamperOnResume = true;
    releaseRead();
    const a = await aPromise;
    expect(a.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(a.json).error.code).toBe("attachment_not_pending");
    const row = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row.status).toBe("ready");
    expect(Buffer.from(inner.objectBytes(finalKey)!).equals(Buffer.from(PNG_1PX))).toBe(true);
    expect(s.h.db.prepare("SELECT object_key FROM r2_delete_outbox WHERE object_key = ?").all(finalKey).length).toBe(0);
    await processR2Outbox(s.h.deps);
    expect(inner.hasObject(finalKey)).toBe(true);
  });

  it("h) enqueueAttachmentDeletion claim semantics: wrong claim skipped, right claim deletes", async () => {
    const s = await setup();
    const { attachmentId } = await presignAndStage(s, PNG_1PX);
    s.h.db
      .prepare("UPDATE attachments SET status = 'verifying', verifying_at = ?, verify_claim = 'mine' WHERE id = ?")
      .run(s.h.clock.now(), attachmentId);
    const now = s.h.clock.now();
    const skipped = enqueueAttachmentDeletion(s.h.db, attachmentId, now, { claim: "other" });
    expect(skipped).toBe("skipped");
    const row1 = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row1.status).toBe("verifying");
    expect(s.h.db.prepare("SELECT COUNT(*) AS n FROM r2_delete_outbox").get() as { n: number }).toMatchObject({ n: 0 });
    const deleted = enqueueAttachmentDeletion(s.h.db, attachmentId, now, { claim: "mine" });
    expect(deleted).toBe("deleted");
    const row2 = s.h.db.prepare("SELECT status FROM attachments WHERE id = ?").get(attachmentId) as { status: string };
    expect(row2.status).toBe("deleted");
    expect((s.h.db.prepare("SELECT COUNT(*) AS n FROM r2_delete_outbox").get() as { n: number }).n).toBeGreaterThan(0);
  });
});
