import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, openSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const evidence = resolve(
  process.env.M2_EVIDENCE_DIR || "/tmp/omnispark-m2-evidence",
);
mkdirSync(evidence, { recursive: true });
const origin = process.env.M2_ORIGIN || "http://127.0.0.1:8788";
try {
  await fetch(origin + "/api/health", { signal: AbortSignal.timeout(500) });
  throw new Error("Refusing to reuse a running server; select a free port");
} catch (e) {
  if (e.message.startsWith("Refusing")) throw e;
}
const secret = () => randomBytes(32).toString("hex");
const env = {
  ...process.env,
  HOST: "127.0.0.1",
  PORT: new URL(origin).port,
  PUBLIC_ORIGIN: origin,
  COOKIE_SECURE: "false",
  SQLITE_PATH: resolve(evidence, `qa-${Date.now()}.db`),
  WEB_DIST_DIR: resolve(root, "apps/client/dist"),
  SERVER_ENCRYPTION_KEY: secret(),
  JWT_SECRET: secret(),
  ACCESS_KEY_PEPPER: secret(),
  BOOTSTRAP_ADMIN_EMAIL: "m2-admin@example.invalid",
  BOOTSTRAP_ADMIN_ACCESS_KEY: secret(),
  SEARXNG_INTERNAL_URL: "",
  R2_ACCOUNT_ID: "",
  R2_ACCESS_KEY_ID: "",
  R2_SECRET_ACCESS_KEY: "",
  GITHUB_CLIENT_ID: "",
  GITHUB_CLIENT_SECRET: "",
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  M2_ORIGIN: origin,
  M2_EVIDENCE_DIR: evidence,
};
env.M2_ADMIN_KEY = env.BOOTSTRAP_ADMIN_ACCESS_KEY;
env.M2_SQLITE_PATH = env.SQLITE_PATH;
const log = openSync(resolve(evidence, "server.log"), "w", 0o600);
const server = spawn(process.execPath, ["apps/server/dist/index.js"], {
  cwd: root,
  env,
  stdio: ["ignore", log, log],
});
async function child(script) {
  const p = spawn(process.execPath, [resolve(import.meta.dirname, script)], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  return new Promise((r) => p.on("exit", (code) => r(code ?? 1)));
}
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(origin + "/api/health")).ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw new Error("Server did not start; inspect server.log");
  const api = await child("api.mjs");
  const browser = await child("browser.mjs");
  process.exitCode = api || browser;
} finally {
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await new Promise((r) => server.on("exit", r));
  }
}
