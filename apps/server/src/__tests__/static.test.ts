import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHarness } from "./harness.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

function makeDist(): string {
  const dir = mkdtempSync(join(tmpdir(), "omnispark-web-dist-"));
  writeFileSync(join(dir, "index.html"), "<html><body>omnispark spa</body></html>");
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "assets", "app.js"), "console.log('app')");
  return dir;
}

describe("static SPA", () => {
  it("serves index.html with CSP and security headers", async () => {
    const dist = makeDist();
    const h = createTestHarness({ env: { WEB_DIST_DIR: dist } });
    const res = await h.request("GET", "/", {});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("omnispark spa");
    const csp = res.headers.get("content-security-policy");
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("https://api.openai.com");
    expect(csp).toContain("wss://");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("SPA fallback serves index.html for deep links; assets get long cache", async () => {
    const dist = makeDist();
    const h = createTestHarness({ env: { WEB_DIST_DIR: dist } });
    const deep = await h.request("GET", "/chat/abc123", {});
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain("omnispark spa");
    const asset = await h.request("GET", "/assets/app.js", {});
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
  });

  it("/api/unknown returns JSON 404, not HTML", async () => {
    const dist = makeDist();
    const h = createTestHarness({ env: { WEB_DIST_DIR: dist } });
    const res = await h.request("GET", "/api/unknown", {});
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = jb<{ error: { code: string } }>()(await res.json());
    expect(body.error.code).toBe("not_found");
  });

  it("path traversal is blocked", async () => {
    const dist = makeDist();
    const h = createTestHarness({ env: { WEB_DIST_DIR: dist } });
    const traversal = await h.request("GET", "/../../etc/passwd", {});
    const text = await traversal.text();
    expect(text).not.toContain("root:");
    const encoded = await h.request("GET", "/%2e%2e/%2e%2e/etc/passwd", {});
    expect(await encoded.text()).not.toContain("root:");
  });

  it("no static serving when dist dir missing index.html", async () => {
    const h = createTestHarness({ env: { WEB_DIST_DIR: "/nonexistent-dir-xyz" } });
    const res = await h.request("GET", "/", {});
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });
});
