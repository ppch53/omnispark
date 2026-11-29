import { describe, expect, it } from "vitest";
import { createTestHarness, type TestHarness } from "./harness.js";
import { pkceS256, randomSecret } from "../lib/crypto.js";

const GH_USER = { id: 424242, login: "octocat", name: "Octo Cat", avatar_url: "https://gh.test/avatar" };

function githubHandler(opts: {
  email?: string | null;
  emailVerified?: boolean;
  user?: object;
} = {}) {
  const email = opts.email === undefined ? "admin@test.dev" : opts.email;
  const verified = opts.emailVerified !== false;
  return (url: string, init: { method: string; body?: string }) => {
    if (url === "https://github.com/login/oauth/access_token") {
      return { status: 200, json: { access_token: "gh-upstream-token", token_type: "bearer" } };
    }
    if (url === "https://api.github.com/user") {
      return { status: 200, json: opts.user ?? GH_USER };
    }
    if (url === "https://api.github.com/user/emails") {
      return {
        status: 200,
        json: email ? [{ email, primary: true, verified }] : [],
      };
    }
    return { status: 404, json: {} };
  };
}

function googleHandler(opts: { email?: string | null; emailVerified?: boolean } = {}) {
  return (url: string) => {
    if (url === "https://oauth2.googleapis.com/token") {
      return { status: 200, json: { access_token: "gg-upstream-token" } };
    }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
      return {
        status: 200,
        json: {
          sub: "gg-subject-1",
          email: opts.email === undefined ? "admin@test.dev" : opts.email,
          email_verified: opts.emailVerified !== false,
          name: "Googly",
          picture: null,
        },
      };
    }
    return { status: 404, json: {} };
  };
}

function startWeb(h: TestHarness, provider = "github", extra = "") {
  return h.request(
    "GET",
    `/api/auth/oauth/${provider}/start?platform=web&redirect=web${extra}`,
    { origin: "https://app.test" },
  );
}

async function extractStateAndCookies(res: Response) {
  expect(res.status).toBe(302);
  const location = res.headers.get("location")!;
  const state = new URL(location).searchParams.get("state")!;
  const cookies: Record<string, string> = {};
  for (const h of res.headers.getSetCookie()) {
    const first = h.split(";")[0]!;
    const eq = first.indexOf("=");
    cookies[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return { location, state, cookies };
}

describe("oauth start", () => {
  it("redirects to github with PKCE and fixed redirect_uri; web sets binding cookie", async () => {
    const h = createTestHarness();
    const res = await startWeb(h);
    const { location, state, cookies } = await extractStateAndCookies(res);
    expect(location.startsWith("https://github.com/login/oauth/authorize")).toBe(true);
    const u = new URL(location);
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.test/api/auth/oauth/github/callback");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("client_id")).toBe("gh-client-id");
    expect(state.length).toBeGreaterThan(20);
    expect(cookies.os_oauth).toMatch(/^osw_/);
    // cookie is HttpOnly scoped to oauth path
    const raw = res.headers.getSetCookie().find((x) => x.startsWith("os_oauth="))!;
    expect(raw).toContain("HttpOnly");
    expect(raw).toContain("Path=/api/auth/oauth");
  });

  it("redirects to google with correct params", async () => {
    const h = createTestHarness();
    const res = await startWeb(h, "google");
    const u = new URL(res.headers.get("location")!);
    expect(u.host).toBe("accounts.google.com");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe("openid email profile");
  });

  it("404 for unconfigured/unknown provider", async () => {
    const h = createTestHarness({ env: { GITHUB_CLIENT_SECRET: "" } });
    const res = await startWeb(h);
    expect(res.status).toBe(404);
    const res2 = await h.request("GET", "/api/auth/oauth/gitlab/start?platform=web&redirect=web");
    expect(res2.status).toBe(404);
  });

  it("platform/callback mismatch rules", async () => {
    const h = createTestHarness();
    // redirect=web requires platform=web
    const bad1 = await h.request("GET", "/api/auth/oauth/github/start?platform=android&redirect=web");
    expect(bad1.status).toBe(400);
    // redirect=app requires correct mode per platform
    const bad2 = await h.request(
      "GET",
      "/api/auth/oauth/github/start?platform=android&redirect=app&codeChallenge=" + "a".repeat(43) + "&state=" + "s".repeat(20) + "&appCallbackMode=custom_scheme",
    );
    expect(bad2.status).toBe(400);
    // android with app_link ok
    const ok = await h.request(
      "GET",
      "/api/auth/oauth/github/start?platform=android&redirect=app&codeChallenge=" + "a".repeat(43) + "&state=" + "s".repeat(20) + "&appCallbackMode=app_link",
    );
    expect(ok.status).toBe(302);
    // ios requires custom_scheme
    const bad3 = await h.request(
      "GET",
      "/api/auth/oauth/github/start?platform=ios&redirect=app&codeChallenge=" + "a".repeat(43) + "&state=" + "s".repeat(20) + "&appCallbackMode=app_link",
    );
    expect(bad3.status).toBe(400);
  });

  it("rate limits oauth start at 30/min", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 30; i++) await startWeb(h);
    const res = await startWeb(h);
    expect(res.status).toBe(429);
  });
});

describe("oauth callback web leg", () => {
  async function completeWebLogin(h: TestHarness, provider = "github") {
    const startRes = await startWeb(h, provider);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const cbRes = await h.request(
      "GET",
      `/api/auth/oauth/${provider}/callback?code=upstream-code&state=${state}`,
      { cookies: { os_oauth: cookies.os_oauth! } },
    );
    return { cbRes, state, cookies };
  }

  it("happy path: allowlist email links identity, sets session cookies, redirects /", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const { cbRes } = await completeWebLogin(h);
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe("https://app.test/");
    const cookies = cbRes.headers.getSetCookie();
    expect(cookies.some((x) => x.startsWith("os_at="))).toBe(true);
    // identity linked to bootstrap admin
    const identity = h.db.prepare("SELECT * FROM oauth_identities WHERE provider = 'github'").get() as {
      user_id: string;
      subject: string;
    };
    expect(identity.subject).toBe("424242");
    const admin = h.db.prepare("SELECT * FROM users WHERE role = 'admin'").get() as { id: string };
    expect(identity.user_id).toBe(admin.id);
  });

  it("second login with same identity resolves to same user", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    await completeWebLogin(h);
    const countBefore = (h.db.prepare("SELECT count(*) c FROM users").get() as { c: number }).c;
    const { cbRes } = await completeWebLogin(h);
    expect(cbRes.status).toBe(302);
    const countAfter = (h.db.prepare("SELECT count(*) c FROM users").get() as { c: number }).c;
    expect(countAfter).toBe(countBefore);
  });

  it("invalid state redirects to login error", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await h.request("GET", "/api/auth/oauth/github/callback?code=x&state=bogus");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://app.test/login?error=invalid_state");
  });

  it("state is single use", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const { state, cookies } = await (async () => {
      const startRes = await startWeb(h);
      return extractStateAndCookies(startRes);
    })();
    const first = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(first.headers.get("location")).toBe("https://app.test/");
    const second = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(second.headers.get("location")).toContain("error=invalid_state");
  });

  it("wrong provider for state → invalid_state", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const startRes = await startWeb(h, "github");
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/google/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toContain("error=invalid_state");
  });

  it("web binding cookie mismatch → invalid_state", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const startRes = await startWeb(h);
    const { state } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: "osw_wrongbinding000000000000000000000000000000000" },
    });
    expect(res.headers.get("location")).toContain("error=invalid_state");
  });

  it("upstream error param → access_denied", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const startRes = await startWeb(h);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request(
      "GET",
      `/api/auth/oauth/github/callback?error=access_denied&state=${state}`,
      { cookies: { os_oauth: cookies.os_oauth! } },
    );
    expect(res.headers.get("location")).toContain("error=access_denied");
  });

  it("upstream exchange failure → upstream_error", async () => {
    const h = createTestHarness({
      fixedFetchHandler: () => ({ status: 500, json: {} }),
    });
    const startRes = await startWeb(h);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toContain("error=upstream_error");
    // upstream token never appears in URL or logs
    expect(res.headers.get("location")).not.toContain("upstream-token");
    expect(h.logLines.join("\n")).not.toContain("gh-upstream-token");
  });

  it("unknown identity without invite → registration_closed", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler({ email: "stranger@test.dev" }) });
    const startRes = await startWeb(h);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toContain("error=registration_closed");
    expect((h.db.prepare("SELECT count(*) c FROM users").get() as { c: number }).c).toBe(1);
  });

  it("unverified email cannot link or register", async () => {
    const h = createTestHarness({
      fixedFetchHandler: githubHandler({ email: "admin@test.dev", emailVerified: false }),
    });
    const startRes = await startWeb(h);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toContain("error=registration_closed");
    expect(h.db.prepare("SELECT count(*) c FROM oauth_identities").get()).toMatchObject({ c: 0 });
  });

  it("invite registration creates member with verified email", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler({ email: "newbie@test.dev" }) });
    const admin = await h.loginNative();
    const invRes = await h.request("POST", "/api/admin/invites", {
      body: { note: "", maxUses: 1, expiresInHours: 1 },
      token: admin.accessToken,
    });
    const invite = (await invRes.json()) as { code: string };
    const startRes = await startWeb(h, "github", `&inviteCode=${invite.code}`);
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toBe("https://app.test/");
    const user = h.db.prepare("SELECT * FROM users WHERE email = 'newbie@test.dev'").get() as {
      role: string;
    };
    expect(user.role).toBe("member");
    const inv = h.db.prepare("SELECT * FROM invites WHERE code = ?").get(invite.code) as {
      used_count: number;
    };
    expect(inv.used_count).toBe(1);
  });

  it("invalid invite code with unknown email → registration_closed", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler({ email: "newbie@test.dev" }) });
    const startRes = await startWeb(h, "github", "&inviteCode=ZZZZZZZZZZZZ");
    const { state, cookies } = await extractStateAndCookies(startRes);
    const res = await h.request("GET", `/api/auth/oauth/github/callback?code=c&state=${state}`, {
      cookies: { os_oauth: cookies.os_oauth! },
    });
    expect(res.headers.get("location")).toContain("error=registration_closed");
  });
});

describe("oauth app leg + exchange", () => {
  const clientVerifier = randomSecret("v").slice(0, 43).padEnd(43, "x");
  const clientChallenge = pkceS256(clientVerifier);
  const clientState = "clientstate1234567890";

  function startApp(h: TestHarness, provider = "github", mode = "app_link", platform = "android") {
    const q = new URLSearchParams({
      platform,
      redirect: "app",
      codeChallenge: clientChallenge,
      state: clientState,
      appCallbackMode: mode,
    });
    if (mode === "loopback") q.set("loopbackPort", "8399");
    return h.request("GET", `/api/auth/oauth/${provider}/start?${q.toString()}`);
  }

  async function completeAppCallback(h: TestHarness, provider = "github", mode = "app_link", platform = "android") {
    const startRes = await startApp(h, provider, mode, platform);
    expect(startRes.status).toBe(302);
    const state = new URL(startRes.headers.get("location")!).searchParams.get("state")!;
    return h.request("GET", `/api/auth/oauth/${provider}/callback?code=upcode&state=${state}`);
  }

  it("app callback redirect contains only code+state", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.origin).toBe("https://app.test");
    expect(loc.pathname).toBe("/app/auth/callback");
    const keys = [...loc.searchParams.keys()].sort();
    expect(keys).toEqual(["code", "state"]);
    expect(loc.searchParams.get("state")).toBe(clientState);
    expect(loc.searchParams.get("code")).toMatch(/^osc_/);
  });

  it("custom_scheme and loopback callback urls", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const resIos = await completeAppCallback(h, "github", "custom_scheme", "ios");
    expect(resIos.headers.get("location")!.startsWith("io.qzz.ppch.omnispark://auth/callback?")).toBe(true);
    // loopback needs macos platform
    const q = new URLSearchParams({
      platform: "macos",
      redirect: "app",
      codeChallenge: clientChallenge,
      state: clientState,
      appCallbackMode: "loopback",
      loopbackPort: "8399",
    });
    const startRes = await h.request("GET", `/api/auth/oauth/github/start?${q}`);
    const state = new URL(startRes.headers.get("location")!).searchParams.get("state")!;
    const resMac = await h.request("GET", `/api/auth/oauth/github/callback?code=upcode&state=${state}`);
    expect(resMac.headers.get("location")!.startsWith("http://127.0.0.1:8399/auth/callback?")).toBe(true);
  });

  it("exchange happy path returns native tokens", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const ex = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "android" },
    });
    expect(ex.status).toBe(200);
    const body = (await ex.json()) as { accessToken: string; user: { email: string } };
    expect(body.accessToken).toMatch(/^osa_/);
    expect(body.user.email).toBe("admin@test.dev");
  });

  it("exchange with wrong verifier → 400 and code is consumed", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const bad = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: "x".repeat(43), deviceName: "pixel", platform: "android" },
    });
    expect(bad.status).toBe(400);
    // even with correct verifier now, code already consumed
    const retry = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "android" },
    });
    expect(retry.status).toBe(400);
  });

  it("exchange code reuse → 400", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const first = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "android" },
    });
    expect(first.status).toBe(200);
    const second = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "android" },
    });
    expect(second.status).toBe(400);
  });

  it("exchange code expires after 60s", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    h.clock.advance(61_000);
    const ex = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "android" },
    });
    expect(ex.status).toBe(400);
  });

  it("exchange rejects web platform", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler() });
    const res = await completeAppCallback(h);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const ex = await h.request("POST", "/api/auth/app/exchange", {
      body: { code, codeVerifier: clientVerifier, deviceName: "pixel", platform: "web" },
    });
    expect(ex.status).toBe(400);
  });

  it("google app leg works", async () => {
    const h = createTestHarness({ fixedFetchHandler: googleHandler() });
    const res = await completeAppCallback(h, "google");
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("code")).toMatch(/^osc_/);
  });

  it("app error redirect goes to app callback not web login", async () => {
    const h = createTestHarness({ fixedFetchHandler: githubHandler({ email: "stranger@test.dev" }) });
    const res = await completeAppCallback(h);
    const loc = res.headers.get("location")!;
    expect(loc.startsWith("https://app.test/app/auth/callback?")).toBe(true);
    expect(loc).toContain("error=registration_closed");
    expect(loc).toContain(`state=${clientState}`);
  });
});
