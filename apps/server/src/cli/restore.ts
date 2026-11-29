/* Restore CLI: pnpm --filter @omnispark/server restore -- --latest | --key <k>  (server must be stopped) */
import { loadConfig } from "../config.js";
import { R2ObjectStore } from "../storage/r2.js";
import { restoreBackup } from "../backup/restore.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const keyIdx = args.indexOf("--key");
  const key = keyIdx >= 0 ? args[keyIdx + 1] : undefined;
  if (!key && !args.includes("--latest")) {
    console.error("usage: restore -- --latest | --key <key>");
    process.exit(1);
  }
  const config = loadConfig();
  if (!config.r2) {
    console.error("R2 is not configured");
    process.exit(1);
  }
  const store = new R2ObjectStore({
    endpoint: config.r2.endpoint,
    bucket: config.r2.bucketName,
    accessKeyId: config.r2.accessKeyId,
    secretAccessKey: config.r2.secretAccessKey,
    accountId: config.r2.accountId,
  });
  const result = await restoreBackup(store, config.serverEncryptionKey, config.sqlitePath, { key });
  console.log(`restored backup ${result.key} over ${config.sqlitePath}; start the server to complete post-restore steps`);
}

main().catch((e) => {
  console.error(`restore failed: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
