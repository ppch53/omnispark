import { hkdfSync, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { writeFileSync, renameSync, rmSync, existsSync } from "node:fs";
import Database from "better-sqlite3";
import type { ObjectStore } from "../storage/object-store.js";

function backupKey(serverKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", serverKey, "", "omnispark-backup-v1", 32));
}

export async function restoreBackup(
  store: ObjectStore,
  serverKey: Buffer,
  sqlitePath: string,
  opts: { key?: string } = {},
): Promise<{ key: string }> {
  let key = opts.key;
  if (!key) {
    const all = await store.listObjects("backups/");
    const backups = all.filter((o) => o.key.endsWith(".db.gz.enc")).sort((a, b) => a.key.localeCompare(b.key));
    const latest = backups[backups.length - 1];
    if (!latest) throw new Error("no backups found");
    key = latest.key;
  }
  const obj = await store.getObject(key, { maxBytes: 1024 * 1024 * 1024 });
  if (!obj) throw new Error(`backup not found: ${key}`);
  const file = Buffer.from(obj.bytes);
  if (file.length < 33 || file.subarray(0, 5).toString() !== "OSBK1") throw new Error("bad backup magic");
  const iv = file.subarray(5, 17);
  const tag = file.subarray(17, 33);
  const ct = file.subarray(33);
  const decipher = createDecipheriv("aes-256-gcm", backupKey(serverKey), iv);
  decipher.setAuthTag(tag);
  const gz = Buffer.concat([decipher.update(ct), decipher.final()]);
  const raw = gunzipSync(gz);
  const tmpPath = `${sqlitePath}.restore-tmp`;
  writeFileSync(tmpPath, raw);
  // validate it is a sqlite db and mark restore pending
  const db = new Database(tmpPath);
  try {
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('restore_pending', '1')").run();
  } finally {
    db.close();
  }
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(sqlitePath + suffix)) rmSync(sqlitePath + suffix);
  }
  renameSync(tmpPath, sqlitePath);
  return { key };
}
