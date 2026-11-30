import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import { loadConfig } from "./config.js";
import { systemClock } from "./clock.js";
import { openDatabase } from "./db/database.js";
import { migrate } from "./db/migrations.js";
import { bootstrapAdmin } from "./auth/bootstrap.js";
import { createDefaultDeps } from "./deps-default.js";
import { createServerApp } from "./app.js";
import { runPostRestoreHookIfPending } from "./backup/post-restore.js";
import { Cron } from "croner";

async function main(): Promise<void> {
  const config = loadConfig();
  const clock = systemClock;
  const db = openDatabase(config.sqlitePath);
  migrate(db);
  bootstrapAdmin(db, clock, config);
  const deps = createDefaultDeps(config, db, clock);
  runPostRestoreHookIfPending(deps);
  const serverApp = createServerApp(deps);

  const server = serve({
    fetch: serverApp.app.fetch,
    port: config.port,
    hostname: config.host,
  });
  serverApp.attachWebSocket(server as unknown as HttpServer);
  deps.logger.info("server listening", { host: config.host, port: config.port });

  const runJob = (name: string, fn: () => Promise<unknown>) => {
    fn().catch((e) => deps.logger.warn(`${name} failed`, { err: String(e) }));
  };
  const housekeepingScheduler = setInterval(
    () => {
      runJob("housekeeping", () => serverApp.jobs.housekeeping());
      deps.limiter.purge();
    },
    5 * 60 * 1000,
  );
  housekeepingScheduler.unref();
  const cleanupScheduler = setInterval(
    () => runJob("expiry cleanup", () => serverApp.jobs.runExpiryCleanup()),
    3600 * 1000,
  );
  cleanupScheduler.unref();
  const gcScheduler = setInterval(
    () => runJob("tombstone gc", () => serverApp.jobs.runTombstoneGc()),
    24 * 3600 * 1000,
  );
  gcScheduler.unref();
  const outboxScheduler = setInterval(
    () => runJob("r2 outbox", () => serverApp.jobs.processR2Outbox()),
    60 * 1000,
  );
  outboxScheduler.unref();
  runJob("expiry cleanup", () => serverApp.jobs.runExpiryCleanup());
  runJob("tombstone gc", () => serverApp.jobs.runTombstoneGc());
  runJob("r2 outbox", () => serverApp.jobs.processR2Outbox());
  let backupCron: Cron | null = null;
  if (deps.objectStore) {
    backupCron = new Cron(config.r2BackupCron, () => {
      runJob("backup", () => serverApp.jobs.runBackup());
    });
  }

  const shutdown = async () => {
    deps.logger.info("shutting down");
    clearInterval(housekeepingScheduler);
    clearInterval(cleanupScheduler);
    clearInterval(gcScheduler);
    clearInterval(outboxScheduler);
    backupCron?.stop();
    await serverApp.shutdown();
    server.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((e) => {
  console.error("fatal startup error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
