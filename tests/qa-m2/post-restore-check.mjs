// Use only on a one-shot restore copy, after the real restore CLI has exited.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dbPath = resolve(process.env.SQLITE_PATH || "");
assert.ok(
  dbPath.startsWith("/tmp/m2-restore"),
  "Only /tmp/m2-restore* copies are accepted",
);
const selectionId = process.env.M2_SELECTION_ID;
const oldEpoch = process.env.M2_OLD_EPOCH;
assert.ok(
  selectionId && oldEpoch,
  "M2_SELECTION_ID and M2_OLD_EPOCH are required",
);
const serverDir = process.env.M2_SERVER_DIR || "/app/apps/server";
const load = (file) =>
  import(pathToFileURL(resolve(serverDir, "dist", file)).href);
const { loadConfig } = await load("config.js");
const { openDatabase } = await load("db/database.js");
const { systemClock } = await load("clock.js");
const { createDefaultDeps } = await load("deps-default.js");
const { runPostRestoreHookIfPending } = await load("backup/post-restore.js");
const config = loadConfig();
const db = openDatabase(dbPath);
const meta = (key) =>
  db.prepare("SELECT value FROM meta WHERE key=?").get(key)?.value;
try {
  assert.equal(
    meta("restore_pending"),
    "1",
    "The actual CLI must mark the restored DB",
  );
  const before = meta("sync_epoch");
  assert.equal(before, oldEpoch, "Snapshot must come from this drill");
  const selection = db
    .prepare("SELECT * FROM conversations WHERE id=?")
    .get(selectionId);
  assert.ok(
    selection &&
      selection.expires_at <= Date.now() &&
      selection.purged_at === null,
  );
  assert.ok(
    db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?")
      .get(selectionId).n > 0,
  );
  const deps = createDefaultDeps(config, db, systemClock);
  assert.equal(runPostRestoreHookIfPending(deps), true);
  assert.notEqual(meta("sync_epoch"), before);
  assert.equal(meta("restore_pending"), undefined);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM idempotency_keys").get().n,
    0,
  );
  assert.equal(
    db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=?")
      .get(selectionId).n,
    0,
  );
  const purged = db
    .prepare("SELECT purged_at, title FROM conversations WHERE id=?")
    .get(selectionId);
  assert.ok(purged.purged_at !== null);
  assert.equal(purged.title, "");
  console.log(
    JSON.stringify({
      result: "POST_RESTORE_CHECK_PASS",
      expiredMessagesPurged: true,
      epochRotated: true,
      idempotencyCleared: true,
    }),
  );
} finally {
  db.close();
}
