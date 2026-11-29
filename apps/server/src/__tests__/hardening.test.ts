import { describe, expect, it } from "vitest";
import { createTestHarness, TEST_ENV } from "./harness.js";
import { loadConfig } from "../config.js";

describe("config validation hardening", () => {
  it("rejects placeholder BOOTSTRAP_ADMIN_ACCESS_KEY", () => {
    expect(() =>
      loadConfig({
        ...TEST_ENV,
        BOOTSTRAP_ADMIN_ACCESS_KEY: "replace_with_strong_random_key_at_least_32_chars",
      }),
    ).toThrow(/placeholder/);
  });

  it("rejects invalid SEARXNG_INTERNAL_URL", () => {
    expect(() => loadConfig({ ...TEST_ENV, SEARXNG_INTERNAL_URL: "not-a-url" })).toThrow();
    expect(() => loadConfig({ ...TEST_ENV, SEARXNG_INTERNAL_URL: "ftp://x.test" })).toThrow();
    expect(loadConfig({ ...TEST_ENV, SEARXNG_INTERNAL_URL: "http://searxng:8080" }).searxngInternalUrl).toBe(
      "http://searxng:8080",
    );
    expect(loadConfig({ ...TEST_ENV, SEARXNG_INTERNAL_URL: "" }).searxngInternalUrl).toBeNull();
  });
});

describe("rate limit retry-after", () => {
  it("key/login 429 carries Retry-After header and retryAfterSec", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 10; i++) {
      await h.request("POST", "/api/auth/key/login", {
        body: { accessKey: "osk_wrong0000000000000000000000000000000", deviceName: "d", platform: "android" },
      });
    }
    const res = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: "osk_wrong0000000000000000000000000000000", deviceName: "d", platform: "android" },
    });
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get("retry-after");
    expect(retryAfter).toBeTruthy();
    const body = (await res.json()) as { error: { retryAfterSec: number } };
    expect(body.error.retryAfterSec).toBe(Number(retryAfter));
    expect(body.error.retryAfterSec).toBeGreaterThan(0);
  });

  it("device start/preview/decision 429 carry Retry-After", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 10; i++) {
      await h.request("POST", "/api/auth/device/start", { body: { deviceName: "x", platform: "android" } });
    }
    const start = await h.request("POST", "/api/auth/device/start", { body: { deviceName: "x", platform: "android" } });
    expect(start.headers.get("retry-after")).toBeTruthy();

    const admin = await h.loginNative();
    for (let i = 0; i < 10; i++) {
      await h.request("POST", "/api/auth/device/preview", { body: { userCode: "ABCDEF" }, token: admin.accessToken });
    }
    const preview = await h.request("POST", "/api/auth/device/preview", {
      body: { userCode: "ABCDEF" },
      token: admin.accessToken,
    });
    expect(preview.headers.get("retry-after")).toBeTruthy();

    for (let i = 0; i < 5; i++) {
      await h.request("POST", "/api/auth/device/decision", {
        body: { userCode: "ABCDEF", decision: "deny" },
        token: admin.accessToken,
      });
    }
    const decision = await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: "ABCDEF", decision: "deny" },
      token: admin.accessToken,
    });
    expect(decision.headers.get("retry-after")).toBeTruthy();
  });

  it("oauth start 429 carries Retry-After", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 30; i++) {
      await h.request("GET", "/api/auth/oauth/github/start?platform=web&redirect=web");
    }
    const res = await h.request("GET", "/api/auth/oauth/github/start?platform=web&redirect=web");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });
});

describe("body size guard", () => {
  it("rejects oversized bodies with 413 payload_too_large before handler", async () => {
    const h = createTestHarness();
    const big = "x".repeat(300 * 1024);
    const res = await h.request("POST", "/api/auth/key/login", {
      body: {},
      headers: { "content-type": "application/json" },
      // raw override below
    });
    expect(res.status).not.toBe(413); // control: small body passes the guard (401/400 fine)
    const raw = await h.rawRequest("POST", "/api/auth/key/login", JSON.stringify({ accessKey: big, deviceName: big, platform: "android" }));
    expect(raw.status).toBe(413);
    const body = (await raw.json()) as { error: { code: string } };
    expect(body.error.code).toBe("payload_too_large");
  });

  it("sync push path allows up to 2 MiB but rejects beyond", async () => {
    const h = createTestHarness();
    // unauthenticated but must pass the body guard first — auth error proves body was accepted
    const withinLimit = await h.rawRequest("POST", "/api/sync/push", JSON.stringify({ padding: "x".repeat(300 * 1024) }));
    expect(withinLimit.status).not.toBe(413);
    const beyond = await h.rawRequest("POST", "/api/sync/push", JSON.stringify({ padding: "x".repeat(2100 * 1024) }));
    expect(beyond.status).toBe(413);
  });
});

describe("login origin ordering", () => {
  it("web login with bad origin gets 403 even for a wrong key (no oracle)", async () => {
    const h = createTestHarness();
    const res = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: "osk_wrong0000000000000000000000000000000", deviceName: "d", platform: "web" },
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("csrf_failed");
  });
});

describe("oauth identity edge cases", () => {
  it("existing email user with existing same-provider identity → registration_closed (never 500)", async () => {
    const handler = (url: string) => {
      if (url === "https://github.com/login/oauth/access_token") {
        return { status: 200, json: { access_token: "gh-tok" } };
      }
      if (url === "https://api.github.com/user") {
        return { status: 200, json: { id: 999, login: "other", name: "Other", avatar_url: null } };
      }
      if (url === "https://api.github.com/user/emails") {
        return { status: 200, json: [{ email: "admin@test.dev", primary: true, verified: true }] };
      }
      return { status: 404, json: {} };
    };
    const h = createTestHarness({ fixedFetchHandler: handler });
    // link identity 999 to admin once (ok: admin has no github identity yet)
    const link = async () => {
      const startRes = await h.request("GET", "/api/auth/oauth/github/start?platform=web&redirect=web");
      const state = new URL(startRes.headers.get("location")!).searchParams.get("state")!;
      const cookie = startRes.headers.getSetCookie().find((x) => x.startsWith("os_oauth="))!.split(";")[0]!;
      const binding = cookie.slice("os_oauth=".length);
      return h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
        cookies: { os_oauth: binding },
      });
    };
    const first = await link();
    expect(first.headers.get("location")).toBe("https://app.test/");
    // now subject 999 is linked to admin. Simulate a DIFFERENT upstream subject with the same email:
    // user admin already has a github identity → registration_closed, no 500.
    h.db.prepare("UPDATE oauth_identities SET subject = '888' WHERE provider = 'github'").run();
    const second = await link();
    expect(second.headers.get("location")).toContain("error=registration_closed");
    expect(second.status).toBe(302);
  });
});

describe("member creation conflicts", () => {
  it("duplicate email → 409 conflict, not 500", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/admin/members", {
      body: { email: "admin@test.dev", displayName: "dupe" },
      token: admin.accessToken,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("conflict");
  });
});
