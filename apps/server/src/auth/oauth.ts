import { enforceRateLimit } from "../lib/ratelimit.js";
import { Hono } from "hono";
import {
  OAuthStartQuerySchema,
  AppOAuthExchangeRequestSchema,
  OAuthProviderSchema,
} from "@omnispark/shared";
import type { z } from "zod";
import type { AppDeps, AppVariables } from "../deps.js";
import { ApiException } from "../lib/errors.js";
import { parseJson, parseQuery } from "../lib/validate.js";
import { immediate } from "../db/database.js";
import { createDeviceSession, newCsrfToken } from "./tokens.js";
import { toUserView } from "./views.js";
import { applySessionCookies } from "./cookies.js";
import {
  b64url,
  hashToken,
  pkceS256,
  randomSecret,
  randomId,
  timingSafeEqualStr,
} from "../lib/crypto.js";
import { createUserSyncState } from "../db/migrations.js";
import { clientIp } from "../lib/client-ip.js";
import { readCookie, serializeCookie } from "../lib/http-security.js";
import { randomBytes } from "node:crypto";
import type { UserRow } from "./rows.js";

type OAuthProvider = z.infer<typeof OAuthProviderSchema>;

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const EXCHANGE_CODE_TTL_MS = 60 * 1000;

interface ChallengeRow {
  id: string;
  upstream_state_hash: string;
  provider: string;
  redirect_kind: "web" | "app";
  platform: string;
  client_code_challenge: string | null;
  client_state: string | null;
  app_callback_mode: string | null;
  loopback_port: number | null;
  invite_code: string | null;
  web_binding_hash: string | null;
  upstream_code_verifier: string;
  created_at: number;
  expires_at: number;
  consumed_at: number | null;
}

function appCallbackUrl(deps: AppDeps, row: ChallengeRow): string {
  if (row.app_callback_mode === "custom_scheme") {
    return `${deps.config.appBundleId}://auth/callback`;
  }
  if (row.app_callback_mode === "app_link") {
    return `${deps.config.publicOrigin}/app/auth/callback`;
  }
  return `http://127.0.0.1:${row.loopback_port}/auth/callback`;
}

interface UpstreamIdentity {
  subject: string;
  email: string | null;
  emailVerified: boolean;
  displayName: string;
  avatarUrl: string | null;
}

async function fetchJson(
  deps: AppDeps,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await deps.fixedFetch(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    } as RequestInit);
    if (!res.ok) throw new Error(`upstream status ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function exchangeAndFetchIdentity(
  deps: AppDeps,
  provider: OAuthProvider,
  code: string,
  row: ChallengeRow,
): Promise<UpstreamIdentity> {
  const cfg = deps.config.oauth[provider];
  if (!cfg) throw new Error("provider not configured");
  const redirectUri = `${deps.config.publicOrigin}/api/auth/oauth/${provider}/callback`;
  const form = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    redirect_uri: redirectUri,
    code_verifier: row.upstream_code_verifier,
  });
  if (provider === "github") {
    const tokenRes = (await fetchJson(deps, "https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    })) as { access_token?: string };
    if (!tokenRes.access_token) throw new Error("no access token");
    const authHeaders = { Authorization: `Bearer ${tokenRes.access_token}`, Accept: "application/json" };
    const user = (await fetchJson(deps, "https://api.github.com/user", {
      headers: authHeaders,
    })) as { id?: number; name?: string | null; login?: string; avatar_url?: string | null };
    if (user.id === undefined) throw new Error("no user id");
    let email: string | null = null;
    let emailVerified = false;
    try {
      const emails = (await fetchJson(deps, "https://api.github.com/user/emails", {
        headers: authHeaders,
      })) as { email: string; primary: boolean; verified: boolean }[];
      const primary = emails.find((e) => e.primary && e.verified);
      if (primary) {
        email = primary.email;
        emailVerified = true;
      }
    } catch {
      // no verified email available
    }
    return {
      subject: String(user.id),
      email,
      emailVerified,
      displayName: user.name || user.login || "user",
      avatarUrl: user.avatar_url ?? null,
    };
  }
  // google
  const tokenRes = (await fetchJson(deps, "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...Object.fromEntries(form), grant_type: "authorization_code" }).toString(),
  })) as { access_token?: string };
  if (!tokenRes.access_token) throw new Error("no access token");
  const info = (await fetchJson(deps, "https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenRes.access_token}` },
  })) as { sub?: string; email?: string; email_verified?: boolean; name?: string; picture?: string };
  if (!info.sub) throw new Error("no subject");
  return {
    subject: info.sub,
    email: info.email ?? null,
    emailVerified: info.email_verified === true,
    displayName: info.name || "user",
    avatarUrl: info.picture ?? null,
  };
}

type Resolution =
  | { ok: true; user: UserRow }
  | { ok: false; error: "registration_closed" | "account_disabled" };

function resolveIdentity(
  deps: AppDeps,
  provider: OAuthProvider,
  identity: UpstreamIdentity,
  inviteCode: string | null,
): Resolution {
  const now = deps.clock.now();
  return immediate(deps.db, () => {
    const existing = deps.db
      .prepare("SELECT user_id FROM oauth_identities WHERE provider = ? AND subject = ?")
      .get(provider, identity.subject) as { user_id: string } | undefined;
    if (existing) {
      const user = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(existing.user_id) as
        | UserRow
        | undefined;
      if (!user) return { ok: false as const, error: "registration_closed" as const };
      if (user.disabled_at != null) return { ok: false as const, error: "account_disabled" as const };
      return { ok: true as const, user };
    }
    if (identity.emailVerified && identity.email) {
      const user = deps.db.prepare("SELECT * FROM users WHERE email = ?").get(identity.email) as
        | UserRow
        | undefined;
      if (user) {
        const dupe = deps.db
          .prepare("SELECT 1 FROM oauth_identities WHERE user_id = ? AND provider = ?")
          .get(user.id, provider);
        if (!dupe) {
          deps.db
            .prepare(
              "INSERT INTO oauth_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .run(provider, identity.subject, user.id, identity.email, now);
          if (user.disabled_at != null) {
            return { ok: false as const, error: "account_disabled" as const };
          }
          return { ok: true as const, user };
        }
        // email already belongs to a user that cannot be linked (already has an
        // identity for this provider): never fall through to invite registration,
        // which would violate the UNIQUE email constraint.
        return { ok: false as const, error: "registration_closed" as const };
      }
    }
    if (inviteCode && identity.emailVerified && identity.email) {
      const consumed = deps.db
        .prepare(
          `UPDATE invites SET used_count = used_count + 1
           WHERE code = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses`,
        )
        .run(inviteCode, now);
      if (consumed.changes === 1) {
        const userId = randomId();
        const displayName = identity.displayName.slice(0, 64) || "user";
        deps.db
          .prepare(
            "INSERT INTO users (id, email, display_name, avatar_url, role, is_bootstrap, created_at) VALUES (?, ?, ?, ?, 'member', 0, ?)",
          )
          .run(userId, identity.email, displayName, identity.avatarUrl, now);
        createUserSyncState(deps.db, userId);
        deps.db
          .prepare(
            "INSERT INTO oauth_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(provider, identity.subject, userId, identity.email, now);
        const user = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(userId) as UserRow;
        return { ok: true as const, user };
      }
    }
    return { ok: false as const, error: "registration_closed" as const };
  });
}

function errorRedirect(
  deps: AppDeps,
  row: ChallengeRow | null,
  error: string,
): string {
  if (row?.redirect_kind === "app") {
    const base = appCallbackUrl(deps, row);
    const params = new URLSearchParams({ error });
    if (row.client_state) params.set("state", row.client_state);
    return `${base}?${params.toString()}`;
  }
  return `${deps.config.publicOrigin}/login?error=${encodeURIComponent(error)}`;
}

export function createOAuthRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();

  // GET /api/auth/oauth/:provider/start
  app.get("/:provider/start", (c) => {
    const provider = c.req.param("provider");
    const parsedProvider = OAuthProviderSchema.safeParse(provider);
    if (!parsedProvider.success) throw new ApiException(404, "oauth_provider_disabled");
    const prov = parsedProvider.data;
    if (!deps.config.oauth[prov]) throw new ApiException(404, "oauth_provider_disabled");
    const ip = clientIp(c, deps.config.trustProxy) ?? "unknown";
    enforceRateLimit(deps, "oauth_start", ip, { limit: 30, windowMs: 60_000 });
    const q = parseQuery(c, OAuthStartQuerySchema);
    if (q.redirect === "web" && q.platform !== "web") {
      throw new ApiException(400, "invalid_request");
    }
    if (q.redirect === "app") {
      if (q.platform === "web") throw new ApiException(400, "invalid_request");
      const mode = q.appCallbackMode!;
      if (q.platform === "android" && mode !== "app_link") throw new ApiException(400, "invalid_request");
      if (q.platform === "ios" && mode !== "custom_scheme") throw new ApiException(400, "invalid_request");
      if (q.platform === "macos" && mode !== "loopback" && mode !== "custom_scheme") {
        throw new ApiException(400, "invalid_request");
      }
    }
    const now = deps.clock.now();
    const upstreamState = randomSecret("oss_");
    const upstreamCodeVerifier = b64url(randomBytes(32));
    const challengeId = randomId();
    let webBindingSecret: string | null = null;
    let webBindingHash: string | null = null;
    if (q.redirect === "web") {
      webBindingSecret = randomSecret("osw_");
      webBindingHash = hashToken(deps.config.jwtSecret, webBindingSecret);
    }
    deps.db
      .prepare(
        `INSERT INTO oauth_challenges (id, upstream_state_hash, provider, redirect_kind, platform,
          client_code_challenge, client_state, app_callback_mode, loopback_port, invite_code,
          web_binding_hash, upstream_code_verifier, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        challengeId,
        hashToken(deps.config.jwtSecret, upstreamState),
        prov,
        q.redirect,
        q.platform,
        q.codeChallenge ?? null,
        q.state ?? null,
        q.appCallbackMode ?? null,
        q.loopbackPort ?? null,
        q.inviteCode ?? null,
        webBindingHash,
        upstreamCodeVerifier,
        now,
        now + CHALLENGE_TTL_MS,
      );
    const redirectUri = `${deps.config.publicOrigin}/api/auth/oauth/${prov}/callback`;
    const cfg = deps.config.oauth[prov]!;
    const challenge = pkceS256(upstreamCodeVerifier);
    let url: string;
    if (prov === "github") {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        scope: "read:user user:email",
        state: upstreamState,
        code_challenge: challenge,
        code_challenge_method: "S256",
        allow_signup: "false",
      });
      url = `https://github.com/login/oauth/authorize?${params.toString()}`;
    } else {
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email profile",
        state: upstreamState,
        code_challenge: challenge,
        code_challenge_method: "S256",
        prompt: "select_account",
      });
      url = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    }
    if (webBindingSecret) {
      c.header(
        "set-cookie",
        serializeCookie("os_oauth", webBindingSecret, {
          path: "/api/auth/oauth",
          maxAge: 600,
          httpOnly: true,
          sameSite: "Lax",
          secure: deps.config.cookieSecure,
        }),
        { append: true },
      );
    }
    return c.redirect(url, 302);
  });

  // GET /api/auth/oauth/:provider/callback
  app.get("/:provider/callback", async (c) => {
    const providerParam = c.req.param("provider");
    const parsedProvider = OAuthProviderSchema.safeParse(providerParam);
    if (!parsedProvider.success) throw new ApiException(404, "oauth_provider_disabled");
    const prov = parsedProvider.data;
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const upstreamError = c.req.query("error");
    const now = deps.clock.now();

    // consume challenge atomically
    const consumeResult = immediate(deps.db, () => {
      const hash = hashToken(deps.config.jwtSecret, state);
      const row = deps.db
        .prepare("SELECT * FROM oauth_challenges WHERE upstream_state_hash = ?")
        .get(hash) as ChallengeRow | undefined;
      if (!row || row.consumed_at != null || row.expires_at <= now || row.provider !== prov) {
        return { row: null };
      }
      deps.db
        .prepare("UPDATE oauth_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
        .run(now, row.id);
      return { row };
    });
    const row = consumeResult.row;
    if (!row) {
      return c.redirect(errorRedirect(deps, null, "invalid_state"), 302);
    }
    const isWeb = row.redirect_kind === "web";
    if (isWeb) {
      const cookieVal = readCookie(c, "os_oauth");
      const cookieOk =
        cookieVal !== null &&
        row.web_binding_hash !== null &&
        hashToken(deps.config.jwtSecret, cookieVal) === row.web_binding_hash;
      // always clear the binding cookie
      c.header(
        "set-cookie",
        serializeCookie("os_oauth", "", {
          path: "/api/auth/oauth",
          maxAge: 0,
          httpOnly: true,
          sameSite: "Lax",
          secure: deps.config.cookieSecure,
        }),
        { append: true },
      );
      if (!cookieOk) {
        return c.redirect(errorRedirect(deps, row, "invalid_state"), 302);
      }
    }
    if (upstreamError) {
      return c.redirect(errorRedirect(deps, row, "access_denied"), 302);
    }
    if (!code) {
      return c.redirect(errorRedirect(deps, row, "invalid_state"), 302);
    }
    let identity: UpstreamIdentity;
    try {
      identity = await exchangeAndFetchIdentity(deps, prov, code, row);
    } catch (e) {
      deps.logger.warn("oauth upstream exchange failed", { provider: prov, err: String(e) });
      return c.redirect(errorRedirect(deps, row, "upstream_error"), 302);
    }
    const resolution = resolveIdentity(deps, prov, identity, row.invite_code);
    if (!resolution.ok) {
      return c.redirect(errorRedirect(deps, row, resolution.error), 302);
    }
    const user = resolution.user;
    if (isWeb) {
      const session = immediate(deps.db, () =>
        createDeviceSession(deps.db, deps.clock, deps.config, {
          userId: user.id,
          deviceName: "Web",
          platform: "web",
        }),
      );
      applySessionCookies(c, deps.config, {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        csrfToken: newCsrfToken(),
      });
      return c.redirect(`${deps.config.publicOrigin}/`, 302);
    }
    // app: create exchange code
    const exchangeCode = randomSecret("osc_");
    deps.db
      .prepare(
        `INSERT INTO oauth_exchange_codes (code_hash, user_id, platform, client_code_challenge, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        hashToken(deps.config.jwtSecret, exchangeCode),
        user.id,
        row.platform,
        row.client_code_challenge ?? "",
        now,
        now + EXCHANGE_CODE_TTL_MS,
      );
    const base = appCallbackUrl(deps, row);
    const params = new URLSearchParams({ code: exchangeCode });
    if (row.client_state) params.set("state", row.client_state);
    return c.redirect(`${base}?${params.toString()}`, 302);
  });

  return app;
}

// POST /api/auth/app/exchange — separate router mounted at /api/auth/app
export function createAppExchangeRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();

  app.post("/exchange", async (c) => {
    const body = await parseJson(c, AppOAuthExchangeRequestSchema);
    if (body.platform === "web") throw new ApiException(400, "invalid_request");
    const now = deps.clock.now();
    const result = immediate(deps.db, () => {
      const hash = hashToken(deps.config.jwtSecret, body.code);
      const row = deps.db
        .prepare("SELECT * FROM oauth_exchange_codes WHERE code_hash = ?")
        .get(hash) as
        | {
            code_hash: string;
            user_id: string;
            platform: string;
            client_code_challenge: string;
            created_at: number;
            expires_at: number;
            consumed_at: number | null;
          }
        | undefined;
      if (!row) return { ok: false as const };
      // consume regardless of validation outcome when found
      deps.db
        .prepare("UPDATE oauth_exchange_codes SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL")
        .run(now, hash);
      if (row.consumed_at != null || row.expires_at <= now) return { ok: false as const };
      if (row.platform !== body.platform) return { ok: false as const };
      const challenge = pkceS256(body.codeVerifier);
      if (!timingSafeEqualStr(challenge, row.client_code_challenge)) return { ok: false as const };
      const user = deps.db.prepare("SELECT * FROM users WHERE id = ?").get(row.user_id) as
        | UserRow
        | undefined;
      if (!user || user.disabled_at != null) return { ok: false as const };
      return { ok: true as const, user };
    });
    if (!result.ok) throw new ApiException(400, "invalid_request");
    const session = immediate(deps.db, () =>
      createDeviceSession(deps.db, deps.clock, deps.config, {
        userId: result.user.id,
        deviceName: body.deviceName,
        platform: body.platform,
      }),
    );
    return c.json({
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresAt: session.accessExpiresAt,
      deviceId: session.deviceId,
      user: toUserView(result.user),
    });
  });

  return app;
}
