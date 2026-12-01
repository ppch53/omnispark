import {
  AccessKeyLoginRequestSchema,
  ApiErrorSchema,
  AppOAuthExchangeRequestSchema,
  AttachmentCompleteRequestSchema,
  AttachmentCompleteResponseSchema,
  AttachmentPresignRequestSchema,
  AttachmentPresignResponseSchema,
  AttachmentReadUrlResponseSchema,
  AuthTokenResponseSchema,
  CreateInviteRequestSchema,
  CreateMemberAccessKeyRequestSchema,
  DeviceCodeDecisionRequestSchema,
  DeviceCodePollRequestSchema,
  DeviceCodePollResponseSchema,
  DeviceCodePreviewRequestSchema,
  DeviceCodePreviewResponseSchema,
  DeviceCodeStartRequestSchema,
  DeviceCodeStartResponseSchema,
  DeviceSessionViewSchema,
  InviteViewSchema,
  ListProvidersResponseSchema,
  MemberAccessKeyCreatedResponseSchema,
  NativeRefreshTokenRequestSchema,
  OAuthStartQuerySchema,
  OwnProviderViewSchema,
  PromoteSelectionResponseSchema,
  ProxyChatRequestSchema,
  SyncPullQuerySchema,
  SyncPullResponseSchema,
  SyncPushRequestSchema,
  SyncPushResponseSchema,
  TestProviderResponseSchema,
  UpsertProviderRequestSchema,
  UserSchema,
  WS_CLOSE_CODES,
  WS_HEARTBEAT_MS,
  WebRefreshTokenRequestSchema,
  WebSearchRequestSchema,
  WebSearchResponseSchema,
  WebSessionResponseSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
  WsTicketResponseSchema,
  type AccessKeyLoginRequest,
  type AppOAuthExchangeRequest,
  type AttachmentCompleteRequest,
  type AttachmentCompleteResponse,
  type AttachmentPresignRequest,
  type AttachmentPresignResponse,
  type AttachmentReadUrlResponse,
  type AuthTokenResponse,
  type CreateInviteRequest,
  type CreateMemberAccessKeyRequest,
  type DeviceCodeDecisionRequest,
  type DeviceCodePollRequest,
  type DeviceCodePollResponse,
  type DeviceCodePreviewRequest,
  type DeviceCodePreviewResponse,
  type DeviceCodeStartRequest,
  type DeviceCodeStartResponse,
  type DeviceSessionView,
  type InviteView,
  type ListProvidersResponse,
  type MemberAccessKeyCreatedResponse,
  type NormalizedSseEvent,
  type OAuthProvider,
  type OAuthStartQuery,
  type OwnProviderView,
  type PromoteSelectionResponse,
  type ProviderView,
  type ProxyChatRequest,
  type SyncPullQuery,
  type SyncPullResponse,
  type SyncPushRequest,
  type SyncPushResponse,
  type TestProviderResponse,
  type UpsertProviderRequest,
  type User,
  type WebSearchRequest,
  type WebSearchResponse,
  type WsTicketResponse,
} from "@omnispark/shared";
import { z } from "zod";
import { captureSecureCredentialWrites, flushSecureCredentialWrites, sessionStorageVault } from "../lib/local-vault.js";
import { isTerminalRefreshError } from "./session-errors.js";
import { parseNormalizedSseStream, streamDirectUpstream } from "./sse.js";
import { nativeBridge } from "./tauri-bridge.js";
import {
  OmniSparkHttpError,
  type BackupResult,
  type OmniSparkBackendAdapter,
  type RealtimeCallbacks,
  type RealtimeConnectionHandle,
  type SessionEstablishResult,
} from "./types.js";

const CSRF_COOKIE_NAME = "os_csrf";
const CSRF_HEADER = "X-CSRF-Token";
const EmptyResponseSchema = z.unknown();

function mainWindowRefreshRequired(): OmniSparkHttpError {
  return new OmniSparkHttpError(401, {
    code: "main_window_refresh_required",
    message: "请回到主窗口刷新登录状态",
    retryable: false,
  });
}

/**
 * Reads a non-HttpOnly cookie (such as `os_csrf`) from `document.cookie` for
 * double-submit CSRF verification per `apps/server/API.md` §2.
 */
function readBrowserCookie(name: string): string | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  for (const part of document.cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

function createStaleSessionError(): OmniSparkHttpError {
  return new OmniSparkHttpError(499, {
    code: "session_superseded",
    message: "会话已切换或已注销，已中止过期请求",
    retryable: false,
  });
}

function combineAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!secondary) {
    return { signal: primary, cleanup: () => undefined };
  }
  const controller = new AbortController();
  if (primary.aborted || secondary.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onAbort = () => controller.abort();
  primary.addEventListener("abort", onAbort, { once: true });
  secondary.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener("abort", onAbort);
      secondary.removeEventListener("abort", onAbort);
    },
  };
}

export class RealBackendAdapter implements OmniSparkBackendAdapter {
  readonly isMock = false;
  private readonly apiBase: string;
  private authGeneration = 0;
  private sessionAbort = new AbortController();
  private refreshInFlight: {
    generation: number;
    promise: Promise<SessionEstablishResult>;
  } | null = null;
  private authTransitionTail: Promise<void> = Promise.resolve();

  constructor(apiBase?: string) {
    const envBase =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
    this.apiBase = (apiBase ?? envBase).replace(/\/+$/, "");
  }

  /**
   * Advances adapter-level session generation, immediately aborting all in-flight HTTP/SSE
   * requests and invalidating any pending refresh/writeback from the previous session (GPT rev 6 Blocker #1).
   */
  advanceSessionGeneration(): number {
    this.authGeneration += 1;
    this.sessionAbort.abort();
    this.sessionAbort = new AbortController();
    this.refreshInFlight = null;
    return this.authGeneration;
  }

  getSessionGeneration(): number {
    return this.authGeneration;
  }

  /**
   * Serializes session-mutating auth transitions (logout, login, OAuth exchange, token/cookie refresh)
   * so an older Web Cookie logout Set-Cookie can NEVER overwrite a newer login Set-Cookie.
   */
  private enqueueAuthTransition<T>(task: () => Promise<T>): Promise<T> {
    const run = this.authTransitionTail.then(task, task);
    this.authTransitionTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private resolveUrl(path: string): string {
    if (path.startsWith("http://") || path.startsWith("https://")) return path;
    return `${this.apiBase}${path}`;
  }

  private resolveWsUrl(): string {
    if (this.apiBase.startsWith("https://")) {
      return `${this.apiBase.replace(/^https:\/\//, "wss://")}/ws`;
    }
    if (this.apiBase.startsWith("http://")) {
      return `${this.apiBase.replace(/^http:\/\//, "ws://")}/ws`;
    }
    const proto =
      typeof window !== "undefined" && window.location.protocol === "https:"
        ? "wss:"
        : "ws:";
    const host =
      typeof window !== "undefined" ? window.location.host : "localhost:3000";
    return `${proto}//${host}/ws`;
  }

  private buildAuthHeaders(method: string): Record<string, string> {
    const headers: Record<string, string> = {};
    const nativeTokens = sessionStorageVault.getNativeTokens();
    if (nativeTokens?.accessToken) {
      headers.Authorization = `Bearer ${nativeTokens.accessToken}`;
    } else if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      // API.md §2: Web Cookie mutating endpoints require double-submit X-CSRF-Token == os_csrf cookie
      const csrfToken = readBrowserCookie(CSRF_COOKIE_NAME);
      if (csrfToken) {
        headers[CSRF_HEADER] = csrfToken;
      }
    }
    return headers;
  }

  private requestCredentials(): RequestCredentials {
    // Native login is cross-origin even before a Bearer token exists. Cookie
    // mode would require credentialed CORS, which the native API does not use.
    return nativeBridge.isNativeTauri() || sessionStorageVault.getNativeTokens()
      ? "omit"
      : "include";
  }

  private async requestJson<S extends z.ZodTypeAny>(
    method: string,
    path: string,
    schema: S,
    body?: unknown,
    allowRefresh = true,
    expectedGen?: number,
  ): Promise<z.output<S>> {
    const reqGen = expectedGen ?? this.authGeneration;
    if (reqGen !== this.authGeneration) {
      throw createStaleSessionError();
    }
    const reqSignal = this.sessionAbort.signal;
    if (reqSignal.aborted) {
      throw createStaleSessionError();
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...this.buildAuthHeaders(method),
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const resp = await fetch(this.resolveUrl(path), {
      method,
      headers,
      credentials: this.requestCredentials(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: reqSignal,
    });

    // Immediately reject stale responses BEFORE touching refresh, retries, or sessionStorageVault!
    if (reqGen !== this.authGeneration || reqSignal.aborted) {
      throw createStaleSessionError();
    }

    if (resp.status === 401 && allowRefresh) {
      let refreshed = false;
      try {
        await this.refreshSession(reqGen);
        refreshed = true;
      } catch (error) {
        if (reqGen !== this.authGeneration || reqSignal.aborted) {
          throw createStaleSessionError();
        }
        if (nativeBridge.isReadOnlyCredentialWindow()) throw mainWindowRefreshRequired();
        throw error;
      }
      if (reqGen !== this.authGeneration || reqSignal.aborted) {
        throw createStaleSessionError();
      }
      if (refreshed) {
        return await this.requestJson(method, path, schema, body, false, reqGen);
      }
    }

    if (!resp.ok) {
      if (resp.status === 401 && nativeBridge.isReadOnlyCredentialWindow()) {
        throw mainWindowRefreshRequired();
      }
      let parsedError = {
        code: `http_${resp.status}`,
        message: `Request failed with HTTP ${resp.status}`,
        retryable: resp.status === 429 || resp.status >= 500,
      } as z.infer<typeof ApiErrorSchema>["error"];

      try {
        const rawErr: unknown = await resp.json();
        const checked = ApiErrorSchema.safeParse(rawErr);
        if (checked.success) {
          parsedError = checked.data.error;
        }
      } catch {
        // Ignore non-JSON fallback error bodies
      }

      const retryAfterHeader = resp.headers.get("Retry-After");
      if (retryAfterHeader && parsedError.retryAfterSec === undefined) {
        const sec = Number(retryAfterHeader);
        if (!Number.isNaN(sec) && sec >= 0) {
          parsedError = { ...parsedError, retryAfterSec: Math.ceil(sec) };
        }
      }

      throw new OmniSparkHttpError(resp.status, parsedError);
    }

    if (resp.status === 204) {
      return schema.parse({});
    }
    const data: unknown = await resp.json();
    if (reqGen !== this.authGeneration || reqSignal.aborted) {
      throw createStaleSessionError();
    }
    return schema.parse(data);
  }

  /* ======================== Auth & Sessions ======================== */

  async getMe(): Promise<SessionEstablishResult | null> {
    const reqGen = this.authGeneration;
    try {
      const data = await this.requestJson(
        "GET",
        "/api/auth/me",
        WebSessionResponseSchema,
        undefined,
        true,
        reqGen,
      );
      if (reqGen !== this.authGeneration) {
        return null;
      }
      const nativeTokens = sessionStorageVault.getNativeTokens();
      if (nativeTokens) {
        return {
          mode: "native_bearer",
          user: data.user,
          deviceId: data.deviceId,
          expiresAt: data.expiresAt,
          tokens: nativeTokens,
        };
      }
      sessionStorageVault.setWebSession(data);
      return {
        mode: "web_cookie",
        user: data.user,
        deviceId: data.deviceId,
        expiresAt: data.expiresAt,
      };
    } catch (err) {
      if (err instanceof OmniSparkHttpError && err.code === "main_window_refresh_required") {
        throw err;
      }
      if (
        err instanceof OmniSparkHttpError &&
        (err.status === 401 ||
          err.status === 403 ||
          err.code === "session_superseded")
      ) {
        return null;
      }
      throw err;
    }
  }

  buildOAuthStartUrl(provider: OAuthProvider, query: OAuthStartQuery): string {
    const valid = OAuthStartQuerySchema.parse(query);
    const params = new URLSearchParams();
    params.set("platform", valid.platform);
    params.set("redirect", valid.redirect);
    if (valid.codeChallenge) params.set("codeChallenge", valid.codeChallenge);
    if (valid.codeChallengeMethod) {
      params.set("codeChallengeMethod", valid.codeChallengeMethod);
    }
    if (valid.state) params.set("state", valid.state);
    if (valid.inviteCode) params.set("inviteCode", valid.inviteCode);
    if (valid.appCallbackMode) params.set("appCallbackMode", valid.appCallbackMode);
    if (valid.loopbackPort !== undefined) {
      params.set("loopbackPort", String(valid.loopbackPort));
    }
    return this.resolveUrl(`/api/auth/oauth/${provider}/start?${params.toString()}`);
  }

  async exchangeAppOAuth(req: AppOAuthExchangeRequest): Promise<SessionEstablishResult> {
    const valid = AppOAuthExchangeRequestSchema.parse(req);
    const myGen = this.advanceSessionGeneration();
    return this.enqueueAuthTransition(async () => {
      if (this.authGeneration !== myGen) {
        throw createStaleSessionError();
      }
      await this.prepareNativeCredentialWrite(myGen);
      const tokens = await this.requestJson(
        "POST",
        "/api/auth/app/exchange",
        AuthTokenResponseSchema,
        valid,
        false,
        myGen,
      );
      if (this.authGeneration !== myGen) {
        throw createStaleSessionError();
      }
      await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(tokens));
      if (this.authGeneration !== myGen) throw createStaleSessionError();
      return {
        mode: "native_bearer",
        user: tokens.user,
        deviceId: tokens.deviceId,
        expiresAt: tokens.expiresAt,
        tokens,
      };
    });
  }

  async loginWithAccessKey(req: AccessKeyLoginRequest): Promise<SessionEstablishResult> {
    const valid = AccessKeyLoginRequestSchema.parse(req);
    const UnionSchema = z.union([AuthTokenResponseSchema, WebSessionResponseSchema]);
    const myGen = this.advanceSessionGeneration();
    return this.enqueueAuthTransition(async () => {
      if (this.authGeneration !== myGen) {
        throw createStaleSessionError();
      }
      await this.prepareNativeCredentialWrite(myGen);
      const res = await this.requestJson(
        "POST",
        "/api/auth/key/login",
        UnionSchema,
        valid,
        false,
        myGen,
      );
      if (this.authGeneration !== myGen) {
        throw createStaleSessionError();
      }
      if ("accessToken" in res) {
        await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(res));
        if (this.authGeneration !== myGen) throw createStaleSessionError();
        return {
          mode: "native_bearer",
          user: res.user,
          deviceId: res.deviceId,
          expiresAt: res.expiresAt,
          tokens: res,
        };
      }
      sessionStorageVault.setWebSession(res);
      return {
        mode: "web_cookie",
        user: res.user,
        deviceId: res.deviceId,
        expiresAt: res.expiresAt,
      };
    });
  }

  private async prepareNativeCredentialWrite(expectedGen: number): Promise<void> {
    if (nativeBridge.isReadOnlyCredentialWindow()) throw mainWindowRefreshRequired();
    await nativeBridge.initializeSecureCredentialStorage();
    if (this.authGeneration !== expectedGen) throw createStaleSessionError();
  }

  async refreshSession(expectedGen?: number): Promise<SessionEstablishResult> {
    const targetGen = expectedGen ?? this.authGeneration;
    if (targetGen !== this.authGeneration) {
      throw createStaleSessionError();
    }
    if (this.refreshInFlight && this.refreshInFlight.generation === targetGen) {
      return this.refreshInFlight.promise;
    }

    const nativeTokensSnapshot = sessionStorageVault.getNativeTokens();
    const targetSignal = this.sessionAbort.signal;

    const promise = this.enqueueAuthTransition(async () => {
      try {
        if (targetGen !== this.authGeneration || targetSignal.aborted) {
          throw createStaleSessionError();
        }
        if (nativeBridge.isReadOnlyCredentialWindow()) {
          // Only main consumes refresh tokens. A secondary WebView re-reads the
          // shared OS vault and retries at most once, including for SSE calls.
          await nativeBridge.reloadSecureCredentials(nativeTokensSnapshot ? {
            userId: nativeTokensSnapshot.user.id,
            deviceId: nativeTokensSnapshot.deviceId,
          } : undefined);
          if (targetGen !== this.authGeneration || targetSignal.aborted) {
            throw createStaleSessionError();
          }
          const latest = sessionStorageVault.getNativeTokens();
          if (!latest || (nativeTokensSnapshot && (
            latest.user.id !== nativeTokensSnapshot.user.id ||
            latest.deviceId !== nativeTokensSnapshot.deviceId
          ))) throw mainWindowRefreshRequired();
          return {
            mode: "native_bearer" as const,
            user: latest.user,
            deviceId: latest.deviceId,
            expiresAt: latest.expiresAt,
            tokens: latest,
          };
        }
        if (nativeTokensSnapshot?.refreshToken || nativeBridge.isNativeTauri()) {
          if (!nativeTokensSnapshot?.refreshToken) {
            throw new Error("No native refresh token available");
          }
          const body = NativeRefreshTokenRequestSchema.parse({
            refreshToken: nativeTokensSnapshot.refreshToken,
          });
          const rotated = await this.requestJson(
            "POST",
            "/api/auth/refresh",
            AuthTokenResponseSchema,
            body,
            false,
            targetGen,
          );
          if (targetGen !== this.authGeneration || targetSignal.aborted) {
            throw createStaleSessionError();
          }
          try {
            await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(rotated));
          } catch (error) {
            if (targetGen !== this.authGeneration || targetSignal.aborted) throw createStaleSessionError();
            const latest = sessionStorageVault.getNativeTokens();
            // The OS backend records a failed durable write. The validated
            // rotated pair is still usable in memory, including during boot.
            if (sessionStorageVault.getPendingNativeTokenWriteRetryAt() === null ||
              latest?.refreshToken !== rotated.refreshToken || latest.accessToken !== rotated.accessToken) throw error;
          }
          if (targetGen !== this.authGeneration || targetSignal.aborted) {
            throw createStaleSessionError();
          }
          return {
            mode: "native_bearer" as const,
            user: rotated.user,
            deviceId: rotated.deviceId,
            expiresAt: rotated.expiresAt,
            tokens: rotated,
          };
        }

        const webBody = WebRefreshTokenRequestSchema.parse({});
        const webSession = await this.requestJson(
          "POST",
          "/api/auth/web/refresh",
          WebSessionResponseSchema,
          webBody,
          false,
          targetGen,
        );
        if (targetGen !== this.authGeneration || targetSignal.aborted) {
          throw createStaleSessionError();
        }
        sessionStorageVault.setWebSession(webSession);
        return {
          mode: "web_cookie" as const,
          user: webSession.user,
          deviceId: webSession.deviceId,
          expiresAt: webSession.expiresAt,
        };
      } catch (error) {
        if (targetGen === this.authGeneration && !targetSignal.aborted &&
          !nativeBridge.isReadOnlyCredentialWindow() && isTerminalRefreshError(error)) {
          // Reuse revokes the entire device family, including when WS was offline.
          // Ordinary session expiry still retains user-isolated keys/offline work.
          // Local tokens are invalidated synchronously even if OS removal fails.
          await flushSecureCredentialWrites(() => {
            if (error.status === 401 && error.code === "refresh_token_reused") sessionStorageVault.purgeAllSessionData();
            else sessionStorageVault.clearSessionTokens();
          }).catch(() => undefined);
        }
        throw error;
      } finally {
        if (this.refreshInFlight?.generation === targetGen) {
          this.refreshInFlight = null;
        }
      }
    });

    this.refreshInFlight = { generation: targetGen, promise };
    return promise;
  }

  private async parseHttpError(resp: Response): Promise<OmniSparkHttpError> {
    let parsedError: z.infer<typeof ApiErrorSchema>["error"] = {
      code: `http_${resp.status}`,
      message: `Request failed with HTTP ${resp.status}`,
      retryable: resp.status === 429 || resp.status >= 500,
    };
    try {
      const rawErr: unknown = await resp.json();
      const checked = ApiErrorSchema.safeParse(rawErr);
      if (checked.success) {
        parsedError = checked.data.error;
      }
    } catch {
      // Ignore non-JSON fallback bodies
    }
    const retryAfterHeader = resp.headers.get("Retry-After");
    if (retryAfterHeader && parsedError.retryAfterSec === undefined) {
      const sec = Number(retryAfterHeader);
      if (!Number.isNaN(sec) && sec >= 0) {
        parsedError = { ...parsedError, retryAfterSec: Math.ceil(sec) };
      }
    }
    return new OmniSparkHttpError(resp.status, parsedError);
  }

  /**
   * Synchronously invalidates local session generation and wipes local secrets BEFORE queuing
   * `/api/auth/logout` on the serialized `authTransitionTail`, so a subsequent login can NEVER
   * race with outgoing logout cookies and local state is never re-wiped afterward.
   *
   * Per `apps/server/API.md` §2 and GPT rev 5 Item #2:
   * - Web Cookie logout reads the LIVE `os_csrf` cookie *inside* `authTransitionTail` (after any
   *   overlapping `/api/auth/web/refresh` has settled and updated cookies) so `X-CSRF-Token` always
   *   pairs with the browser's current cookie jar.
   * - Handles mid-flight `403 csrf_failed` (retries when `os_csrf` rotated) and `401` (refreshes
   *   via `/api/auth/web/refresh` and retries `/api/auth/logout` with the rotated `os_csrf`).
   * - Confirms the server logout result: resolves only when server revocation is confirmed (2xx,
   *   `account_disabled`, or unrefreshable/reused 401 session), and rejects otherwise instead of
   *   silently succeeding while leaving a server session alive.
   */
  async logout(): Promise<void> {
    const capturedNativeTokens = sessionStorageVault.getNativeTokens();

    // Synchronously invalidate prior session & wipe local secrets BEFORE any subsequent login can run
    this.advanceSessionGeneration();
    const purge = captureSecureCredentialWrites(() => sessionStorageVault.purgeAllSessionData());

    await this.enqueueAuthTransition(async () => {
      try {
        if (capturedNativeTokens?.accessToken) {
          await this.logoutNativeSession(capturedNativeTokens);
          return;
        }
        if (nativeBridge.isReadOnlyCredentialWindow()) throw mainWindowRefreshRequired();
        await this.logoutWebCookieSession();
      } finally {
        await purge.completion;
      }
    });
  }

  private async logoutNativeSession(
    tokens: AuthTokenResponse,
  ): Promise<void> {
    const postNativeLogout = (accessToken: string) =>
      fetch(this.resolveUrl("/api/auth/logout"), {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        credentials: "omit",
      });

    const resp = await postNativeLogout(tokens.accessToken);
    if (resp.ok) return;

    if (resp.status === 403) {
      const err = await this.parseHttpError(resp);
      if (err.code === "account_disabled") return;
      throw err;
    }

    if (resp.status === 401 && tokens.refreshToken) {
      if (nativeBridge.isReadOnlyCredentialWindow()) {
        await nativeBridge.reloadSecureCredentials({ userId: tokens.user.id, deviceId: tokens.deviceId });
        const latest = sessionStorageVault.getNativeTokens();
        // Forget only this view's cache again; never clear main's OS vault.
        sessionStorageVault.purgeAllSessionData();
        if (!latest || latest.deviceId !== tokens.deviceId || latest.user.id !== tokens.user.id) {
          throw mainWindowRefreshRequired();
        }
        const retry = await postNativeLogout(latest.accessToken);
        if (retry.ok) return;
        if (retry.status === 401) throw mainWindowRefreshRequired();
        const error = await this.parseHttpError(retry);
        if (error.code === "account_disabled") return;
        throw error;
      }
      const refreshResp = await fetch(this.resolveUrl("/api/auth/refresh"), {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        credentials: "omit",
        body: JSON.stringify({ refreshToken: tokens.refreshToken }),
      });
      if (refreshResp.status === 401) {
        return;
      }
      if (refreshResp.status === 403) {
        const refreshErr = await this.parseHttpError(refreshResp);
        if (refreshErr.code === "account_disabled") return;
        throw refreshErr;
      }
      if (!refreshResp.ok) {
        throw await this.parseHttpError(refreshResp);
      }
      const rotated = AuthTokenResponseSchema.parse(await refreshResp.json());
      const retryResp = await postNativeLogout(rotated.accessToken);
      if (retryResp.ok) return;
      if (retryResp.status === 403) {
        const retryErr = await this.parseHttpError(retryResp);
        if (retryErr.code === "account_disabled") return;
        throw retryErr;
      }
      throw await this.parseHttpError(retryResp);
    }

    throw await this.parseHttpError(resp);
  }

  private async logoutWebCookieSession(): Promise<void> {
    const postWebLogout = async (): Promise<{ resp: Response; sentCsrf: string | null }> => {
      const sentCsrf = readBrowserCookie(CSRF_COOKIE_NAME);
      const headers: Record<string, string> = {
        Accept: "application/json",
      };
      if (sentCsrf) {
        headers[CSRF_HEADER] = sentCsrf;
      }
      const resp = await fetch(this.resolveUrl("/api/auth/logout"), {
        method: "POST",
        headers,
        credentials: "include",
      });
      return { resp, sentCsrf };
    };

    const postWebRefresh = async (): Promise<{ resp: Response; sentCsrf: string | null }> => {
      const sentCsrf = readBrowserCookie(CSRF_COOKIE_NAME);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
      };
      if (sentCsrf) {
        headers[CSRF_HEADER] = sentCsrf;
      }
      const resp = await fetch(this.resolveUrl("/api/auth/web/refresh"), {
        method: "POST",
        headers,
        credentials: "include",
        body: "{}",
      });
      return { resp, sentCsrf };
    };

    let csrfRetriesRemaining = 2;
    let refreshRetriesRemaining = 2;

    while (true) {
      const { resp, sentCsrf } = await postWebLogout();
      if (resp.ok) {
        return;
      }

      if (resp.status === 403) {
        const err = await this.parseHttpError(resp);
        if (err.code === "account_disabled") {
          return;
        }
        if (err.code === "csrf_failed" && csrfRetriesRemaining > 0) {
          const freshCsrf = readBrowserCookie(CSRF_COOKIE_NAME);
          if (freshCsrf && freshCsrf !== sentCsrf) {
            csrfRetriesRemaining -= 1;
            continue;
          }
        }
        throw err;
      }

      if (resp.status === 401) {
        if (refreshRetriesRemaining <= 0) {
          throw await this.parseHttpError(resp);
        }
        refreshRetriesRemaining -= 1;

        const { resp: refreshResp, sentCsrf: refreshSentCsrf } = await postWebRefresh();
        if (refreshResp.ok) {
          // Server rotated os_at, os_rt, and os_csrf -> retry logout with live os_csrf and verify result
          continue;
        }
        if (refreshResp.status === 401) {
          // No valid refresh session (or refresh_token_reused already revoked family & cleared cookies)
          return;
        }
        if (refreshResp.status === 403) {
          const refreshErr = await this.parseHttpError(refreshResp);
          if (refreshErr.code === "account_disabled") {
            return;
          }
          if (refreshErr.code === "csrf_failed" && csrfRetriesRemaining > 0) {
            const freshCsrf = readBrowserCookie(CSRF_COOKIE_NAME);
            if (freshCsrf && freshCsrf !== refreshSentCsrf) {
              // Concurrent refresh rotated cookies mid-flight -> retry logout directly with fresh cookie jar
              csrfRetriesRemaining -= 1;
              continue;
            }
          }
          throw refreshErr;
        }
        throw await this.parseHttpError(refreshResp);
      }

      throw await this.parseHttpError(resp);
    }
  }

  async listDevices(): Promise<DeviceSessionView[]> {
    const res = await this.requestJson(
      "GET",
      "/api/auth/devices",
      z.object({ devices: z.array(DeviceSessionViewSchema) }),
    );
    return res.devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/api/auth/devices/${encodeURIComponent(deviceId)}`,
      EmptyResponseSchema,
    );
  }

  async createWsTicket(): Promise<WsTicketResponse> {
    return this.requestJson("POST", "/api/auth/ws-ticket", WsTicketResponseSchema);
  }

  /* ======================== 6-Digit Device Pairing ======================== */

  async startDeviceCode(req: DeviceCodeStartRequest): Promise<DeviceCodeStartResponse> {
    const valid = DeviceCodeStartRequestSchema.parse(req);
    if (valid.platform === "web") {
      throw new OmniSparkHttpError(400, {
        code: "invalid_request",
        message: "Web 端不支持发起 6 位设备配对码，请使用 OAuth 或 Access Key 登录",
        retryable: false,
        details: { reason: "web_pairing_start_unsupported" },
      });
    }
    return this.requestJson(
      "POST",
      "/api/auth/device/start",
      DeviceCodeStartResponseSchema,
      valid,
      false,
    );
  }

  async pollDeviceCode(req: DeviceCodePollRequest): Promise<DeviceCodePollResponse> {
    const valid = DeviceCodePollRequestSchema.parse(req);
    const reqGen = this.authGeneration;
    const res = await this.requestJson(
      "POST",
      "/api/auth/device/poll",
      DeviceCodePollResponseSchema,
      valid,
      false,
      reqGen,
    );
    if (res.status === "approved" && reqGen === this.authGeneration) {
      await this.prepareNativeCredentialWrite(reqGen);
      await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(res.auth));
      if (reqGen !== this.authGeneration) throw createStaleSessionError();
    }
    return res;
  }

  async previewDeviceCode(req: DeviceCodePreviewRequest): Promise<DeviceCodePreviewResponse> {
    const valid = DeviceCodePreviewRequestSchema.parse(req);
    return this.requestJson(
      "POST",
      "/api/auth/device/preview",
      DeviceCodePreviewResponseSchema,
      valid,
    );
  }

  async decideDeviceCode(req: DeviceCodeDecisionRequest): Promise<void> {
    const valid = DeviceCodeDecisionRequestSchema.parse(req);
    await this.requestJson(
      "POST",
      "/api/auth/device/decision",
      z.object({ status: z.enum(["approved", "denied"]) }),
      valid,
    );
  }

  /* ======================== Providers ======================== */

  async listProviders(): Promise<ListProvidersResponse> {
    return this.requestJson("GET", "/api/providers", ListProvidersResponseSchema);
  }

  async upsertProvider(req: UpsertProviderRequest): Promise<OwnProviderView> {
    // Enforce CONTRACT §1.2 & §3.1: direct-mode requests NEVER carry apiKey!
    // Per API.md §4 & §8: POST /api/providers creates (201), PUT /api/providers/:id updates (200);
    // both return unwrapped OwnProviderView.
    const valid = UpsertProviderRequestSchema.parse(req);
    if (valid.id) {
      return this.requestJson(
        "PUT",
        `/api/providers/${encodeURIComponent(valid.id)}`,
        OwnProviderViewSchema,
        valid,
      );
    }
    return this.requestJson(
      "POST",
      "/api/providers",
      OwnProviderViewSchema,
      valid,
    );
  }

  async deleteProvider(providerId: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/api/providers/${encodeURIComponent(providerId)}`,
      EmptyResponseSchema,
    );
  }

  async testProvider(providerId: string): Promise<TestProviderResponse> {
    return this.requestJson(
      "POST",
      `/api/providers/${encodeURIComponent(providerId)}/test`,
      TestProviderResponseSchema,
    );
  }

  /* ======================== Chat Stream & Search ======================== */

  async *streamChat(
    provider: ProviderView,
    req: ProxyChatRequest,
    signal: AbortSignal,
    localDirectCredential?: { apiKey: string; confirmedOrigin: string } | null,
  ): AsyncGenerator<NormalizedSseEvent, void, unknown> {
    const validReq = ProxyChatRequestSchema.parse(req);
    const reqGen = this.authGeneration;
    const combined = combineAbortSignals(this.sessionAbort.signal, signal);

    try {
      if (!provider.isShared && provider.routeMode === "direct") {
        if (!localDirectCredential) {
          yield {
            type: "error",
            code: "upstream_auth",
            message:
              "该直连渠道尚未在本机为当前地址确认 API Key，请先在「设置 → 渠道管理」录入",
            retryable: false,
          };
          return;
        }
        yield* streamDirectUpstream(
          provider,
          localDirectCredential,
          validReq,
          combined.signal,
          {
            isNativeTauri: nativeBridge.isNativeTauri(),
            ...(nativeBridge.isNativeTauri() ? {
              fetch: (url: string, init: RequestInit) => nativeBridge.fetchDirectUpstream(url, init),
            } : {}),
          },
        );
        return;
      }

      const executeProxyFetch = () => {
        return fetch(this.resolveUrl("/api/proxy/chat/completions"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
            ...this.buildAuthHeaders("POST"),
          },
          credentials: this.requestCredentials(),
          body: JSON.stringify(validReq),
          signal: combined.signal,
        });
      };

      let resp = await executeProxyFetch();

      if (reqGen !== this.authGeneration || combined.signal.aborted) {
        yield { type: "done", finishReason: "aborted" };
        return;
      }

      if (resp.status === 401) {
        let refreshed = false;
        try {
          await this.refreshSession(reqGen);
          refreshed = true;
        } catch (error) {
          if (reqGen !== this.authGeneration || combined.signal.aborted) {
            yield { type: "done", finishReason: "aborted" };
            return;
          }
          yield {
            type: "error",
            code: nativeBridge.isReadOnlyCredentialWindow() || isTerminalRefreshError(error)
              ? "upstream_auth" : "upstream_unavailable",
            message: nativeBridge.isReadOnlyCredentialWindow()
              ? mainWindowRefreshRequired().message : "暂时无法续期会话，请重新登录或稍后重试",
            retryable: !nativeBridge.isReadOnlyCredentialWindow() && !isTerminalRefreshError(error),
          };
          return;
        }
        if (reqGen !== this.authGeneration || combined.signal.aborted) {
          yield { type: "done", finishReason: "aborted" };
          return;
        }
        if (refreshed) {
          resp = await executeProxyFetch();
          if (reqGen !== this.authGeneration || combined.signal.aborted) {
            yield { type: "done", finishReason: "aborted" };
            return;
          }
        }
      }

      if (!resp.ok || !resp.body) {
        if (resp.status === 401 && nativeBridge.isReadOnlyCredentialWindow()) {
          yield { type: "error", code: "upstream_auth", message: mainWindowRefreshRequired().message, retryable: false };
          return;
        }
        let msg = `流式请求失败 (HTTP ${resp.status})`;
        let retryable = resp.status === 429 || resp.status >= 500;
        try {
          const rawErr: unknown = await resp.json();
          const checked = ApiErrorSchema.safeParse(rawErr);
          if (checked.success) {
            msg = checked.data.error.message;
            retryable = checked.data.error.retryable ?? retryable;
          }
        } catch {
          // Ignore
        }
        yield {
          type: "error",
          code: resp.status === 403 ? "model_not_allowed" : "upstream_bad_request",
          message: msg,
          retryable,
        };
        return;
      }

      yield* parseNormalizedSseStream(resp.body, combined.signal);
    } finally {
      combined.cleanup();
    }
  }

  async searchWeb(req: WebSearchRequest): Promise<WebSearchResponse> {
    const valid = WebSearchRequestSchema.parse(req);
    return this.requestJson("POST", "/api/search", WebSearchResponseSchema, valid);
  }

  /* ======================== Sync & Promote ======================== */

  async syncPull(query: SyncPullQuery): Promise<SyncPullResponse> {
    const valid = SyncPullQuerySchema.parse(query);
    const qs = new URLSearchParams();
    qs.set("mode", valid.mode);
    qs.set("cursor", String(valid.cursor));
    qs.set("limit", String(valid.limit));
    if (valid.syncEpoch) qs.set("syncEpoch", valid.syncEpoch);
    if (valid.snapshotCursor !== undefined) {
      qs.set("snapshotCursor", String(valid.snapshotCursor));
    }
    return this.requestJson(
      "GET",
      `/api/sync/pull?${qs.toString()}`,
      SyncPullResponseSchema,
    );
  }

  async syncPush(req: SyncPushRequest): Promise<SyncPushResponse> {
    const valid = SyncPushRequestSchema.parse(req);
    return this.requestJson("POST", "/api/sync/push", SyncPushResponseSchema, valid);
  }

  async promoteSelection(conversationId: string): Promise<PromoteSelectionResponse> {
    return this.requestJson(
      "POST",
      `/api/selections/${encodeURIComponent(conversationId)}/promote`,
      PromoteSelectionResponseSchema,
    );
  }

  /* ======================== R2 Attachments ======================== */

  async presignAttachment(req: AttachmentPresignRequest): Promise<AttachmentPresignResponse> {
    const valid = AttachmentPresignRequestSchema.parse(req);
    return this.requestJson(
      "POST",
      "/api/attachments/presign",
      AttachmentPresignResponseSchema,
      valid,
    );
  }

  async uploadStagingBytes(
    uploadUrl: string,
    blob: Blob,
    requiredHeaders: Record<string, string>,
  ): Promise<void> {
    const resp = await fetch(uploadUrl, {
      method: "PUT",
      headers: requiredHeaders,
      body: blob,
      signal: this.sessionAbort.signal,
    });
    if (!resp.ok) {
      throw new Error(`R2 staging upload failed with HTTP ${resp.status}`);
    }
  }

  async completeAttachment(
    attachmentId: string,
    req: AttachmentCompleteRequest,
  ): Promise<AttachmentCompleteResponse> {
    const valid = AttachmentCompleteRequestSchema.parse(req);
    return this.requestJson(
      "POST",
      `/api/attachments/${encodeURIComponent(attachmentId)}/complete`,
      AttachmentCompleteResponseSchema,
      valid,
    );
  }

  async getAttachmentReadUrl(attachmentId: string): Promise<AttachmentReadUrlResponse> {
    return this.requestJson(
      "GET",
      `/api/attachments/${encodeURIComponent(attachmentId)}/url`,
      AttachmentReadUrlResponseSchema,
    );
  }

  /* ======================== Admin ======================== */

  async listInvites(): Promise<InviteView[]> {
    const res = await this.requestJson(
      "GET",
      "/api/admin/invites",
      z.object({ invites: z.array(InviteViewSchema) }),
    );
    return res.invites;
  }

  async createInvite(req: CreateInviteRequest): Promise<InviteView> {
    const valid = CreateInviteRequestSchema.parse(req);
    return this.requestJson(
      "POST",
      "/api/admin/invites",
      InviteViewSchema,
      valid,
    );
  }

  async revokeInvite(inviteId: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/api/admin/invites/${encodeURIComponent(inviteId)}`,
      EmptyResponseSchema,
    );
  }

  async listMembers(): Promise<User[]> {
    const res = await this.requestJson(
      "GET",
      "/api/admin/users",
      z.object({ users: z.array(UserSchema) }),
    );
    return res.users;
  }

  async createMember(
    req: CreateMemberAccessKeyRequest,
  ): Promise<MemberAccessKeyCreatedResponse> {
    const valid = CreateMemberAccessKeyRequestSchema.parse(req);
    return this.requestJson(
      "POST",
      "/api/admin/members",
      MemberAccessKeyCreatedResponseSchema,
      valid,
    );
  }

  async rotateMemberKey(userId: string): Promise<MemberAccessKeyCreatedResponse> {
    return this.requestJson(
      "POST",
      `/api/admin/users/${encodeURIComponent(userId)}/access-key`,
      MemberAccessKeyCreatedResponseSchema,
    );
  }

  async setMemberDisabled(userId: string, disabled: boolean): Promise<void> {
    await this.requestJson(
      "POST",
      `/api/admin/users/${encodeURIComponent(userId)}/${disabled ? "disable" : "enable"}`,
      EmptyResponseSchema,
    );
  }

  async triggerBackup(): Promise<BackupResult> {
    const res = await this.requestJson(
      "POST",
      "/api/admin/backup/r2",
      z.object({
        key: z.string().min(1),
        sizeBytes: z.number().int().nonnegative(),
        createdAt: z.number().int().nonnegative(),
      }),
    );
    return {
      key: res.key,
      snapshotKey: res.key,
      sizeBytes: res.sizeBytes,
      createdAt: res.createdAt,
    };
  }

  /* ======================== Realtime WebSocket (CONTRACT §4.3) ======================== */

  connectRealtime(callbacks: RealtimeCallbacks): RealtimeConnectionHandle {
    if (nativeBridge.isReadOnlyCredentialWindow()) {
      callbacks.onStatusChange?.("disconnected");
      return { sendAck: () => undefined, disconnect: () => undefined };
    }
    const wsGen = this.authGeneration;
    let ws: WebSocket | null = null;
    let releaseSocket: (() => void) | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let attempt = 0;
    let connectionSequence = 0;

    const isStale = () => disposed || wsGen !== this.authGeneration;
    const clearReconnect = () => {
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
    };
    const retireSocket = () => {
      const release = releaseSocket;
      releaseSocket = null;
      ws = null;
      release?.();
    };
    const dispose = () => {
      disposed = true;
      connectionSequence += 1;
      clearReconnect();
      retireSocket();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };

    const connectOnce = async () => {
      if (isStale()) return;
      const sequence = ++connectionSequence;
      clearReconnect();
      // Detach callbacks and timers before closing a previous CONNECTING socket.
      retireSocket();
      const isCurrentAttempt = () => !isStale() && sequence === connectionSequence;
      callbacks.onStatusChange?.("connecting");
      if (!isCurrentAttempt()) return;

      let authFrame: z.infer<typeof WsClientFrameSchema>;
      try {
        const nativeTokens = sessionStorageVault.getNativeTokens();
        if (nativeTokens?.accessToken) {
          authFrame = WsClientFrameSchema.parse({ type: "auth", token: nativeTokens.accessToken });
        } else {
          const ticketRes = await this.requestJson(
            "POST", "/api/auth/ws-ticket", WsTicketResponseSchema, undefined, true, wsGen,
          );
          if (!isCurrentAttempt()) return;
          authFrame = WsClientFrameSchema.parse({ type: "auth", ticket: ticketRes.ticket });
        }
      } catch {
        if (isCurrentAttempt()) scheduleReconnect();
        return;
      }

      if (!isCurrentAttempt()) return;
      const socket = new WebSocket(this.resolveWsUrl());
      ws = socket;
      const isCurrentSocket = () => isCurrentAttempt() && ws === socket;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      const authDeadline = setTimeout(() => {
        if (isCurrentSocket()) socket.close();
      }, WS_HEARTBEAT_MS.AUTH_TIMEOUT);
      const clearSocketTimers = () => {
        clearTimeout(authDeadline);
        if (pingTimer !== null) clearInterval(pingTimer);
        pingTimer = null;
      };
      releaseSocket = () => {
        clearSocketTimers();
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
      };

      socket.onopen = () => {
        if (!isCurrentSocket() || socket.readyState !== WebSocket.OPEN) {
          socket.close();
          return;
        }
        socket.send(JSON.stringify(authFrame));
        pingTimer = setInterval(() => {
          if (!isCurrentSocket()) {
            clearSocketTimers();
            socket.close();
            return;
          }
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(WsClientFrameSchema.parse({ type: "ping", ts: Date.now() })));
          }
        }, WS_HEARTBEAT_MS.CLIENT_PING_INTERVAL);
      };

      socket.onmessage = (ev) => {
        if (!isCurrentSocket()) return;
        try {
          const frame = WsServerFrameSchema.parse(JSON.parse(String(ev.data)));
          if (frame.type === "auth:ok") {
            clearTimeout(authDeadline);
            attempt = 0;
            callbacks.onStatusChange?.("connected");
          } else if (frame.type === "auth:error") {
            clearTimeout(authDeadline);
            if (frame.reason === "revoked") {
              dispose();
              callbacks.onStatusChange?.("revoked");
              return;
            }
          }
          callbacks.onFrame(frame);
        } catch {
          // Ignore malformed frame.
        }
      };

      socket.onclose = (ev) => {
        clearSocketTimers();
        if (!isCurrentSocket()) return;
        retireSocket();
        if (ev.code === WS_CLOSE_CODES.REVOKED || ev.code === WS_CLOSE_CODES.REPLACED) {
          dispose();
          callbacks.onStatusChange?.(ev.code === WS_CLOSE_CODES.REVOKED ? "revoked" : "disconnected");
          return;
        }
        callbacks.onStatusChange?.("disconnected");
        scheduleReconnect();
      };

      socket.onerror = () => {
        if (isCurrentSocket()) socket.close();
      };
    };

    const scheduleReconnect = () => {
      if (isStale()) return;
      clearReconnect();
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      reconnectTimer = setTimeout(() => { void connectOnce(); }, delay);
    };

    const onVisibility = () => {
      if (!isStale() && typeof document !== "undefined" && document.visibilityState === "visible" &&
        (!ws || ws.readyState !== WebSocket.OPEN)) {
        void connectOnce();
      }
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void connectOnce();

    return {
      sendAck(cursor: number) {
        if (!isStale() && ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(WsClientFrameSchema.parse({ type: "sync:ack", cursor })));
        }
      },
      disconnect: dispose,
    };
  }
}
