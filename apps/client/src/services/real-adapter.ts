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
import { sessionStorageVault } from "../lib/local-vault.js";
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

const CSRF_HEADER = "X-OmniSpark-CSRF";

export class RealBackendAdapter implements OmniSparkBackendAdapter {
  readonly isMock = false;
  private readonly apiBase: string;
  private refreshInFlight: Promise<SessionEstablishResult> | null = null;

  constructor(apiBase?: string) {
    const envBase =
      (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
    this.apiBase = (apiBase ?? envBase).replace(/\/+$/, "");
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
    } else if (method !== "GET" && method !== "HEAD") {
      // CONTRACT §2.4: Web Cookie mutating endpoints require anti-CSRF custom header
      headers[CSRF_HEADER] = "1";
    }
    return headers;
  }

  private async requestJson<S extends z.ZodTypeAny>(
    method: string,
    path: string,
    schema: S,
    body?: unknown,
    allowRefresh = true,
  ): Promise<z.output<S>> {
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
      credentials: sessionStorageVault.getNativeTokens() ? "omit" : "include",
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (resp.status === 401 && allowRefresh) {
      try {
        await this.refreshSession();
        return await this.requestJson(method, path, schema, body, false);
      } catch {
        sessionStorageVault.purgeAllSessionData();
      }
    }

    if (!resp.ok) {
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
    return schema.parse(data);
  }

  /* ======================== Auth & Sessions ======================== */

  async getMe(): Promise<SessionEstablishResult | null> {
    try {
      const data = await this.requestJson(
        "GET",
        "/api/auth/me",
        WebSessionResponseSchema,
      );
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
      if (err instanceof OmniSparkHttpError && (err.status === 401 || err.status === 403)) {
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
    const tokens = await this.requestJson(
      "POST",
      "/api/auth/app/exchange",
      AuthTokenResponseSchema,
      valid,
      false,
    );
    sessionStorageVault.setNativeTokens(tokens);
    return {
      mode: "native_bearer",
      user: tokens.user,
      deviceId: tokens.deviceId,
      expiresAt: tokens.expiresAt,
      tokens,
    };
  }

  async loginWithAccessKey(req: AccessKeyLoginRequest): Promise<SessionEstablishResult> {
    const valid = AccessKeyLoginRequestSchema.parse(req);
    const UnionSchema = z.union([AuthTokenResponseSchema, WebSessionResponseSchema]);
    const res = await this.requestJson(
      "POST",
      "/api/auth/key/login",
      UnionSchema,
      valid,
      false,
    );
    if ("accessToken" in res) {
      sessionStorageVault.setNativeTokens(res);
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
  }

  async refreshSession(): Promise<SessionEstablishResult> {
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      try {
        const nativeTokens = sessionStorageVault.getNativeTokens();
        if (nativeTokens?.refreshToken || nativeBridge.isNativeTauri()) {
          if (!nativeTokens?.refreshToken) {
            throw new Error("No native refresh token available");
          }
          const body = NativeRefreshTokenRequestSchema.parse({
            refreshToken: nativeTokens.refreshToken,
          });
          const rotated = await this.requestJson(
            "POST",
            "/api/auth/refresh",
            AuthTokenResponseSchema,
            body,
            false,
          );
          sessionStorageVault.setNativeTokens(rotated);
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
        );
        sessionStorageVault.setWebSession(webSession);
        return {
          mode: "web_cookie" as const,
          user: webSession.user,
          deviceId: webSession.deviceId,
          expiresAt: webSession.expiresAt,
        };
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  async logout(): Promise<void> {
    try {
      await this.requestJson(
        "POST",
        "/api/auth/logout",
        z.object({ ok: z.boolean().optional() }),
        {},
        false,
      );
    } finally {
      sessionStorageVault.purgeAllSessionData();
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
      z.object({ ok: z.boolean().optional() }),
      {},
    );
  }

  async createWsTicket(): Promise<WsTicketResponse> {
    return this.requestJson("POST", "/api/auth/ws-ticket", WsTicketResponseSchema, {});
  }

  /* ======================== 6-Digit Device Pairing ======================== */

  async startDeviceCode(req: DeviceCodeStartRequest): Promise<DeviceCodeStartResponse> {
    const valid = DeviceCodeStartRequestSchema.parse(req);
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
    const res = await this.requestJson(
      "POST",
      "/api/auth/device/poll",
      DeviceCodePollResponseSchema,
      valid,
      false,
    );
    if (res.status === "approved") {
      sessionStorageVault.setNativeTokens(res.auth);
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
      z.object({ ok: z.boolean().optional() }),
      valid,
    );
  }

  /* ======================== Providers ======================== */

  async listProviders(): Promise<ListProvidersResponse> {
    return this.requestJson("GET", "/api/providers", ListProvidersResponseSchema);
  }

  async upsertProvider(req: UpsertProviderRequest): Promise<OwnProviderView> {
    // Enforce CONTRACT §1.2 & §3.1: direct-mode requests NEVER carry apiKey!
    const valid = UpsertProviderRequestSchema.parse(req);
    const res = await this.requestJson(
      "POST",
      "/api/providers",
      z.object({ provider: OwnProviderViewSchema }).or(OwnProviderViewSchema),
      valid,
    );
    return "provider" in res ? res.provider : res;
  }

  async deleteProvider(providerId: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/api/providers/${encodeURIComponent(providerId)}`,
      z.object({ ok: z.boolean().optional() }),
      {},
    );
  }

  async testProvider(providerId: string): Promise<TestProviderResponse> {
    return this.requestJson(
      "POST",
      `/api/providers/${encodeURIComponent(providerId)}/test`,
      TestProviderResponseSchema,
      {},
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
        signal,
      );
      return;
    }

    const resp = await fetch(this.resolveUrl("/api/proxy/chat/completions"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...this.buildAuthHeaders("POST"),
      },
      credentials: sessionStorageVault.getNativeTokens() ? "omit" : "include",
      body: JSON.stringify(validReq),
      signal,
    });

    if (!resp.ok || !resp.body) {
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

    yield* parseNormalizedSseStream(resp.body, signal);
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
      {},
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
    const res = await this.requestJson(
      "POST",
      "/api/admin/invites",
      z.object({ invite: InviteViewSchema }).or(InviteViewSchema),
      valid,
    );
    return "invite" in res ? res.invite : res;
  }

  async revokeInvite(inviteId: string): Promise<void> {
    await this.requestJson(
      "DELETE",
      `/api/admin/invites/${encodeURIComponent(inviteId)}`,
      z.object({ ok: z.boolean().optional() }),
      {},
    );
  }

  async listMembers(): Promise<User[]> {
    const res = await this.requestJson(
      "GET",
      "/api/admin/members",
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
      `/api/admin/members/${encodeURIComponent(userId)}/rotate-key`,
      MemberAccessKeyCreatedResponseSchema,
      {},
    );
  }

  async setMemberDisabled(userId: string, disabled: boolean): Promise<User> {
    const res = await this.requestJson(
      "PATCH",
      `/api/admin/members/${encodeURIComponent(userId)}`,
      z.object({ user: UserSchema }).or(UserSchema),
      { disabled },
    );
    return "user" in res ? res.user : res;
  }

  async triggerBackup(): Promise<BackupResult> {
    return this.requestJson(
      "POST",
      "/api/admin/backup",
      z.object({
        ok: z.boolean(),
        snapshotKey: z.string().default("r2://backups/manual-snapshot.enc.gz"),
        createdAt: z.number().int().nonnegative(),
      }),
      {},
    );
  }

  /* ======================== Realtime WebSocket (CONTRACT §4.3) ======================== */

  connectRealtime(callbacks: RealtimeCallbacks): RealtimeConnectionHandle {
    let ws: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let attempt = 0;

    const clearTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connectOnce = async () => {
      if (disposed) return;
      callbacks.onStatusChange?.("connecting");

      let authFrame: z.infer<typeof WsClientFrameSchema>;
      try {
        const nativeTokens = sessionStorageVault.getNativeTokens();
        if (nativeTokens?.accessToken) {
          authFrame = WsClientFrameSchema.parse({
            type: "auth",
            token: nativeTokens.accessToken,
          });
        } else {
          const ticketRes = await this.createWsTicket();
          authFrame = WsClientFrameSchema.parse({
            type: "auth",
            ticket: ticketRes.ticket,
          });
        }
      } catch {
        scheduleReconnect();
        return;
      }

      if (disposed) return;
      ws = new WebSocket(this.resolveWsUrl());

      const authDeadline = setTimeout(() => {
        ws?.close();
      }, WS_HEARTBEAT_MS.AUTH_TIMEOUT);

      ws.onopen = () => {
        ws?.send(JSON.stringify(authFrame));
        pingTimer = setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            const ping = WsClientFrameSchema.parse({
              type: "ping",
              ts: Date.now(),
            });
            ws.send(JSON.stringify(ping));
          }
        }, WS_HEARTBEAT_MS.CLIENT_PING_INTERVAL);
      };

      ws.onmessage = (ev) => {
        if (disposed) return;
        try {
          const raw: unknown = JSON.parse(String(ev.data));
          const frame = WsServerFrameSchema.parse(raw);
          if (frame.type === "auth:ok") {
            clearTimeout(authDeadline);
            attempt = 0;
            callbacks.onStatusChange?.("connected");
          } else if (frame.type === "auth:error") {
            clearTimeout(authDeadline);
            if (frame.reason === "revoked") {
              disposed = true;
              callbacks.onStatusChange?.("revoked");
              ws?.close();
              return;
            }
          }
          callbacks.onFrame(frame);
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = (ev) => {
        clearTimeout(authDeadline);
        clearTimers();
        if (disposed) return;
        if (ev.code === WS_CLOSE_CODES.REVOKED) {
          disposed = true;
          callbacks.onStatusChange?.("revoked");
          return;
        }
        callbacks.onStatusChange?.("disconnected");
        scheduleReconnect();
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const scheduleReconnect = () => {
      if (disposed) return;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        void connectOnce();
      }, delay);
    };

    const onVisibility = () => {
      if (
        !disposed &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        (!ws || ws.readyState !== WebSocket.OPEN)
      ) {
        clearTimers();
        void connectOnce();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    void connectOnce();

    return {
      sendAck(cursor: number) {
        if (ws?.readyState === WebSocket.OPEN) {
          const ack = WsClientFrameSchema.parse({ type: "sync:ack", cursor });
          ws.send(JSON.stringify(ack));
        }
      },
      disconnect() {
        disposed = true;
        clearTimers();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibility);
        }
        ws?.close();
      },
    };
  }
}
