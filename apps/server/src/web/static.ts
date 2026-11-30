import { readFileSync, existsSync, statSync } from "node:fs";
import { join, normalize, extname, resolve, sep } from "node:path";
import type { Hono } from "hono";
import type { AppDeps, AppVariables } from "../deps.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

export function buildCsp(deps: AppDeps): string {
  const r2Origin = deps.config.r2 ? new URL(deps.config.r2.endpoint).origin : "";
  const pub = new URL(deps.config.publicOrigin);
  const wsOrigin = `${pub.protocol === "https:" ? "wss" : "ws"}://${pub.host}`;
  const connect = [
    "'self'",
    deps.config.publicOrigin,
    wsOrigin,
    ...(r2Origin ? [r2Origin] : []),
    "https://api.openai.com",
    "https://generativelanguage.googleapis.com",
    "https://api.anthropic.com",
    "https://openrouter.ai",
    ...deps.config.cspConnectSrcExtra,
  ].join(" ");
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${r2Origin ? " " + r2Origin : ""}`,
    "font-src 'self' data:",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

const STATIC_HEADERS = (csp: string): Record<string, string> => ({
  "Content-Security-Policy": csp,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
});

/** Mount SPA static file serving when the web dist dir exists with index.html. */
export function mountStatic(app: Hono<{ Variables: AppVariables }>, deps: AppDeps, distDir: string): boolean {
  const root = resolve(distDir);
  const indexPath = join(root, "index.html");
  if (!existsSync(indexPath)) return false;
  const csp = buildCsp(deps);
  const headers = STATIC_HEADERS(csp);
  const indexHtml = readFileSync(indexPath);

  const serveFile = (path: string, isIndex: boolean) => {
    const ext = extname(path).toLowerCase();
    const mime = MIME[ext] ?? "application/octet-stream";
    const body = readFileSync(path);
    const cache =
      isIndex || ext === ".html"
        ? "no-store"
        : path.includes(`${sep}assets${sep}`) || path.includes("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache";
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: { "content-type": mime, "cache-control": cache, ...headers },
    });
  };

  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const path = c.req.path;
    if (path.startsWith("/api/") || path === "/api" || path.startsWith("/ws") || path.startsWith("/.well-known/")) {
      return next();
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      // malformed percent-encoding — not a servable path
      return c.json({ error: { code: "invalid_request", message: "Invalid request" } }, 400);
    }
    const rel = normalize(decoded).replace(/^(\.\.[/\\])+/, "");
    const filePath = resolve(join(root, rel));
    if (!filePath.startsWith(root + sep) && filePath !== root) {
      return next();
    }
    if (filePath !== root && existsSync(filePath) && statSync(filePath).isFile()) {
      return serveFile(filePath, false);
    }
    // SPA fallback
    return serveFile(indexPath, true);
  });
  return true;
}
