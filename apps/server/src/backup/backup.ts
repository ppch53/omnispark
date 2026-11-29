import { hkdfSync, createCipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppDeps } from "../deps.js";

export interface BackupResult {
  key: string;
  sizeBytes: number;
  createdAt: number;
}

function backupKey(serverKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", serverKey, "", "omnispark-backup-v1", 32));
}

/** OSBK1 (5 bytes) | iv(12) | tag(16) | ciphertext(gzip(sqlite db)) */
export async function createBackup(deps: AppDeps): Promise<BackupResult> {
  if (!deps.objectStore) throw new Error("storage_unavailable");
  const tmp = join(tmpdir(), `omnispark-backup-${process.pid}-${Date.now()}.db`);
  try {
    mkdirSync(tmpdir(), { recursive: true });
    await deps.db.backup(tmp);
    const raw = readFileSync(tmp);
    const gz = gzipSync(raw);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", backupKey(deps.config.serverEncryptionKey), iv);
    const ct = Buffer.concat([cipher.update(gz), cipher.final()]);
    const tag = cipher.getAuthTag();
    const createdAt = deps.clock.now();
    const iso = new Date(createdAt).toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "");
    const key = `backups/omnispark-${iso}.db.gz.enc`;
    const file = Buffer.concat([Buffer.from("OSBK1"), iv, tag, ct]);
    await deps.objectStore.putObject(key, new Uint8Array(file), { contentType: "application/octet-stream" });

    // retention: delete oldest beyond R2_BACKUP_RETENTION_COUNT
    const all = await deps.objectStore.listObjects("backups/");
    const backupObjs = all.filter((o) => o.key.endsWith(".db.gz.enc")).sort((a, b) => a.key.localeCompare(b.key));
    const excess = backupObjs.length - deps.config.r2BackupRetentionCount;
    for (let i = 0; i < excess; i++) {
      await deps.objectStore.deleteObject(backupObjs[i]!.key).catch(() => {});
    }
    return { key, sizeBytes: file.length, createdAt };
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}
