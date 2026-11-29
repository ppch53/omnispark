import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { hkdfSync, createDecipheriv } from "node:crypto";
import { createTestHarness } from "./harness.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { createBackup } from "../backup/backup.js";
import { restoreBackup } from "../backup/restore.js";
import { runPostRestoreHookIfPending } from "../backup/post-restore.js";
import { openDatabase } from "../db/database.js";
import { migrate } from "../db/migrations.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

function decryptBackup(file: Uint8Array, serverKey: Buffer): Buffer {
  const buf = Buffer.from(file);
  const iv = buf.subarray(5, 17);
  const tag = buf.subarray(17, 33);
  const ct = buf.subarray(33);
  const key = Buffer.from(hkdfSync("sha256", serverKey, "", "omnispark-backup-v1", 32));
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return gunzipSync(Buffer.concat([decipher.update(ct), decipher.final()]));
}

describe("backup", () => {
  it("produces OSBK1 encrypted gzip object without plaintext sqlite header; decrypts back", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store, env: { R2_BACKUP_RETENTION_COUNT: "3" } });
    const result = await createBackup(h.deps);
    expect(result.key).toMatch(/^backups\/omnispark-.+\.db\.gz\.enc$/);
    const obj = store.objectBytes(result.key)!;
    expect(Buffer.from(obj).subarray(0, 5).toString()).toBe("OSBK1");
    expect(Buffer.from(obj).includes(Buffer.from("SQLite format 3"))).toBe(false);
    const raw = decryptBackup(obj, h.deps.config.serverEncryptionKey);
    expect(raw.subarray(0, 16).toString()).toBe("SQLite format 3\u0000");
  });

  it("retention keeps N newest backups", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store, env: { R2_BACKUP_RETENTION_COUNT: "2" } });
    for (let i = 0; i < 4; i++) {
      h.clock.advance(60_000);
      await createBackup(h.deps);
    }
    const all = await store.listObjects("backups/");
    const backups = all.filter((o) => o.key.endsWith(".db.gz.enc"));
    expect(backups.length).toBe(2);
  });

  it("admin endpoint: 503 without store; non-admin forbidden; rate limited 1/5min", async () => {
    const noStore = createTestHarness();
    const a1 = await noStore.loginNative();
    const res = await noStore.request("POST", "/api/admin/backup/r2", { token: a1.accessToken });
    expect(res.status).toBe(503);

    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    const member = await h.createMember(null);
    const mLogin = await h.loginKey("android", member.accessKey);
    const mToken = jb<{ accessToken: string }>()(await mLogin.json()).accessToken;
    const forbidden = await h.request("POST", "/api/admin/backup/r2", { token: mToken });
    expect(forbidden.status).toBe(403);
    const admin = await h.loginNative();
    const first = await h.request("POST", "/api/admin/backup/r2", { token: admin.accessToken });
    expect(first.status).toBe(200);
    const body = jb<{ key: string; sizeBytes: number }>()(await first.json());
    expect(body.key).toContain("backups/");
    const second = await h.request("POST", "/api/admin/backup/r2", { token: admin.accessToken });
    expect(second.status).toBe(429);
  });

  it("restore round-trip into temp dir sets restore_pending; hook rotates epoch and clears idempotency", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    // seed some content + an idempotency row
    const oldEpoch = (h.db.prepare("SELECT value FROM meta WHERE key = 'sync_epoch'").get() as { value: string }).value;
    h.db
      .prepare("INSERT INTO idempotency_keys (user_id, scope, key, request_hash, result_json, created_at) VALUES ('u', 's', 'k', 'h', '{}', 0)")
      .run();
    await createBackup(h.deps);

    // restore over a fresh file db
    const dir = mkdtempSync(join(tmpdir(), "omnispark-restore-test-"));
    const sqlitePath = join(dir, "test.db");
    const seedDb = openDatabase(sqlitePath);
    migrate(seedDb);
    seedDb.close();
    const result = await restoreBackup(store, h.deps.config.serverEncryptionKey, sqlitePath);
    expect(result.key).toContain("backups/");

    // open the restored db: restore_pending set
    const restored = openDatabase(sqlitePath);
    const pending = restored.prepare("SELECT value FROM meta WHERE key = 'restore_pending'").get();
    expect(pending).toBeTruthy();

    // hook: epoch rotates, idempotency cleared, flag cleared
    const deps2 = { ...h.deps, db: restored };
    const ran = runPostRestoreHookIfPending(deps2);
    expect(ran).toBe(true);
    const newEpoch = (restored.prepare("SELECT value FROM meta WHERE key = 'sync_epoch'").get() as { value: string }).value;
    expect(newEpoch).not.toBe(oldEpoch);
    const idem = restored.prepare("SELECT COUNT(*) AS n FROM idempotency_keys").get() as { n: number };
    expect(idem.n).toBe(0);
    const flag = restored.prepare("SELECT value FROM meta WHERE key = 'restore_pending'").get();
    expect(flag).toBeUndefined();
    // hook is a no-op the second time
    expect(runPostRestoreHookIfPending(deps2)).toBe(false);
    restored.close();
  });

  it("post-restore: old-epoch push gets 409 sync_epoch_mismatch and delta pull resetRequired", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    const login = await h.loginNative();
    // capture epoch then rotate it as the hook would
    const before = (h.db.prepare("SELECT value FROM meta WHERE key = 'sync_epoch'").get() as { value: string }).value;
    h.db.prepare("UPDATE meta SET value = 'new-epoch-after-restore' WHERE key = 'sync_epoch'").run();
    const push = await h.request("POST", "/api/sync/push", {
      body: { syncEpoch: before, lastSyncedCursor: 0, idempotencyKey: "key-postrestore-test-pad", conversations: [], messages: [], preferences: null },
      token: login.accessToken,
    });
    expect(push.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(await push.json()).error.code).toBe("sync_epoch_mismatch");
    const pull = await h.request("GET", `/api/sync/pull?syncEpoch=${before}&cursor=0&limit=100`, {
      token: login.accessToken,
    });
    const pullBody = jb<{ resetRequired: boolean }>()(await pull.json());
    expect(pullBody.resetRequired).toBe(true);
  });
});
