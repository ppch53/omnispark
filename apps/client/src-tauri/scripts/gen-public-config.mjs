#!/usr/bin/env node
// Generates src-tauri/tauri.public.conf.json from PUBLIC_ORIGIN (+ optional R2_UPLOAD_ORIGIN,
// OMNISPARK_CSP_CONNECT_EXTRA). All values must be bare origins; https only, except http
// localhost/127.0.0.1 with OMNISPARK_ALLOW_INSECURE_DEV=1.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "tauri.public.conf.json");

function fail(msg) {
  console.error(`gen-public-config: ${msg}`);
  process.exit(1);
}

function parseOrigin(name, value, { required = false } = {}) {
  if (value == null || value === "") {
    if (required) fail(`${name} is required`);
    return null;
  }
  if (typeof value !== "string" || value.includes("*")) fail(`${name} must not contain wildcards`);
  const trimmed = value.trim().replace(/\/+$/, "");
  if (/\s/.test(trimmed)) fail(`${name} must not contain whitespace`);
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    fail(`${name} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (url.username || url.password) fail(`${name} must not contain userinfo`);
  if (url.pathname !== "/" ) fail(`${name} must not contain a path`);
  if (url.search) fail(`${name} must not contain a query string`);
  if (url.hash) fail(`${name} must not contain a fragment`);
  if (url.origin !== trimmed) fail(`${name} must be a bare origin (scheme://host[:port])`);
  if (url.protocol === "https:") return trimmed;
  if (url.protocol === "http:") {
    const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (isLocal && process.env.OMNISPARK_ALLOW_INSECURE_DEV === "1") return trimmed;
    fail(`${name}: http is only allowed for localhost/127.0.0.1 with OMNISPARK_ALLOW_INSECURE_DEV=1`);
  }
  fail(`${name}: unsupported scheme ${url.protocol}`);
}

const publicOrigin = parseOrigin("PUBLIC_ORIGIN", process.env.PUBLIC_ORIGIN, { required: true });
const r2Origin = parseOrigin("R2_UPLOAD_ORIGIN", process.env.R2_UPLOAD_ORIGIN);
const extras = (process.env.OMNISPARK_CSP_CONNECT_EXTRA ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0)
  .map((s, i) => parseOrigin(`OMNISPARK_CSP_CONNECT_EXTRA[${i}]`, s));

const publicHost = new URL(publicOrigin).host;
const isHttp = publicOrigin.startsWith("http:");
const wsOrigin = `${isHttp ? "ws" : "wss"}://${publicHost}`;

function dedup(list) {
  return [...new Set(list.filter((x) => x != null))];
}

const imgSrc = dedup(["'self'", "data:", "blob:", publicOrigin, r2Origin]);
const connectSrc = dedup([
  "'self'",
  "ipc:",
  "http://ipc.localhost",
  "https://api.openai.com",
  "https://generativelanguage.googleapis.com",
  "https://api.anthropic.com",
  "https://openrouter.ai",
  publicOrigin,
  wsOrigin,
  r2Origin,
  ...extras,
]);

const csp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  `img-src ${imgSrc.join(" ")}`,
  "font-src 'self' data:",
  `connect-src ${connectSrc.join(" ")}`,
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

const config = {
  app: {
    security: {
      csp,
      capabilities: [
        "main-capability",
        "selection-capability",
        "android-main-capability",
        "direct-http-capability",
        ...(extras.length ? [{
          identifier: "deployment-direct-http",
          description: "Native direct HTTP limited to deployment-configured upstream origins",
          windows: ["main", "selection"],
          permissions: [{
            identifier: "http:default",
            allow: dedup(extras).map((origin) => ({ url: `${origin}/*` })),
          }],
        }] : []),
      ],
    },
  },
  plugins: {
    "deep-link": {
      mobile: [
        { scheme: ["io.qzz.ppch.omnispark"], host: "auth", appLink: false },
        {
          scheme: ["https"],
          host: publicHost,
          pathPrefix: ["/app/auth/callback"],
          appLink: true,
        },
      ],
    },
  },
};

writeFileSync(outPath, JSON.stringify(config, null, 2) + "\n");
console.log(`written ${outPath}`);
console.log(`csp: ${csp}`);
