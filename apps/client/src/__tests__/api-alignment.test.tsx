import {
  SafeHttpUrlSchema,
  type OwnProviderView,
  type User,
} from "@omnispark/shared";
import { render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthScreen } from "../components/auth/AuthScreen.js";
import {
  resetSecureCredentialBackendForTests,
  sessionStorageVault,
} from "../lib/local-vault.js";
import {
  MockBackendAdapter,
  OmniSparkHttpError,
  RealBackendAdapter,
  backendAdapter,
  isMockModeEnabled,
} from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

const SAMPLE_USER: User = {
  id: "user-admin-01",
  email: "owner@omnispark.example",
  displayName: "Owner",
  avatarUrl: null,
  role: "admin",
  disabled: false,
  createdAt: 1_700_000_000_000,
};

const SAMPLE_MEMBER: User = {
  id: "user-member-02",
  email: "member@omnispark.example",
  displayName: "Member",
  avatarUrl: null,
  role: "member",
  disabled: false,
  createdAt: 1_700_000_000_100,
};

const SAMPLE_PROVIDER: OwnProviderView = {
  id: "prov-vps-01",
  isShared: false,
  name: "Primary OpenAI",
  kind: "openai_compatible",
  routeMode: "vps_proxy",
  baseUrl: "https://api.openai.com/v1",
  hasApiKey: true,
  apiKeyHint: "sk-1…9999",
  models: [
    {
      id: "gpt-5.4-mini",
      label: "GPT-5.4 Mini",
      supportsVision: true,
      supportsNativeWebSearch: false,
      supportsReasoning: false,
    },
  ],
  sharedWithMembers: true,
  sharedModelIds: ["gpt-5.4-mini"],
  updatedAt: 1_700_000_000_200,
};

function setCsrfCookie(value: string) {
  document.cookie = `os_csrf=${value}; path=/`;
}

function clearCsrfCookie() {
  document.cookie = "os_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
}

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
}

describe("Frontend ↔ Backend API alignment (apps/server/API.md §8)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearCsrfCookie();
    resetSecureCredentialBackendForTests();
    sessionStorageVault.purgeAllSessionData();
  });

  afterEach(() => {
    clearCsrfCookie();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends double-submit X-CSRF-Token from os_csrf cookie (never X-OmniSpark-CSRF) on Web mutating requests, and omits it on GET or Bearer requests", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-tok-alpha-001");

    const seen: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
      credentials: RequestCredentials | undefined;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seen.push({ method, url, headers, credentials: init?.credentials });

        if (url.endsWith("/api/auth/ws-ticket")) {
          return new Response(
            JSON.stringify({ ticket: "ost_ticket_1234567890", expiresAt: Date.now() + 30_000 }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/providers")) {
          return new Response(JSON.stringify({ providers: [SAMPLE_PROVIDER] }), { status: 200 });
        }
        if (url.endsWith("/api/selections/sel-1/promote")) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: "sel-1",
                type: "chat",
                title: "Promoted",
                providerId: "prov-vps-01",
                modelId: "gpt-5.4-mini",
                pinned: false,
                expiresAt: null,
                promotedAt: Date.now(),
                sourcePlatform: "macos",
                sourceApp: "Safari",
                selectionPresetId: null,
                version: 2,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                deletedAt: null,
                purgedAt: null,
              },
              latestCursor: 12,
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      }),
    );

    await adapter.createWsTicket();
    await adapter.promoteSelection("sel-1");
    await adapter.listProviders();

    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.credentials).toBe("include");
    expect(seen[0]!.headers["X-CSRF-Token"]).toBe("csrf-tok-alpha-001");
    expect(seen[0]!.headers["X-OmniSpark-CSRF"]).toBeUndefined();

    expect(seen[1]!.method).toBe("POST");
    expect(seen[1]!.headers["X-CSRF-Token"]).toBe("csrf-tok-alpha-001");
    expect(seen[1]!.headers["X-OmniSpark-CSRF"]).toBeUndefined();

    // GET request must not send CSRF header
    expect(seen[2]!.method).toBe("GET");
    expect(seen[2]!.headers["X-CSRF-Token"]).toBeUndefined();

    // Native Bearer mode uses Authorization header + credentials: omit, without CSRF header
    sessionStorageVault.setNativeTokens({
      accessToken: "native-at-1234567890",
      refreshToken: "native-rt-1234567890abcdef",
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-mac-1",
      user: SAMPLE_USER,
    });
    await adapter.deleteProvider("prov-vps-01");
    expect(seen[3]!.method).toBe("DELETE");
    expect(seen[3]!.credentials).toBe("omit");
    expect(seen[3]!.headers.Authorization).toBe("Bearer native-at-1234567890");
    expect(seen[3]!.headers["X-CSRF-Token"]).toBeUndefined();
  });

  it("rotates os_csrf via POST /api/auth/web/refresh on 401 and retries original request, proxy stream, and logout with the rotated X-CSRF-Token", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-v1");

    const calls: Array<{ url: string; csrf: string | undefined }> = [];
    let pushAttempt = 0;
    let proxyAttempt = 0;
    let logoutAttempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url, csrf: headers["X-CSRF-Token"] });

        if (url.endsWith("/api/sync/push")) {
          pushAttempt += 1;
          if (pushAttempt === 1) {
            return new Response(
              JSON.stringify({ error: { code: "unauthorized", message: "Expired" } }),
              { status: 401 },
            );
          }
          return new Response(
            JSON.stringify({
              syncEpoch: "ep-1",
              latestCursor: 5,
              serverTime: Date.now(),
              acceptedConversationIds: [],
              acceptedMessageIds: [],
              acceptedPreferences: false,
              rejected: [],
            }),
            { status: 200 },
          );
        }

        if (url.endsWith("/api/auth/web/refresh")) {
          // Server rotates os_csrf cookie on refresh
          const nextToken =
            headers["X-CSRF-Token"] === "csrf-v1"
              ? "csrf-v2"
              : headers["X-CSRF-Token"] === "csrf-v2"
                ? "csrf-v3"
                : "csrf-v4";
          setCsrfCookie(nextToken);
          return new Response(
            JSON.stringify({
              expiresAt: Date.now() + 900_000,
              deviceId: "dev-web-1",
              user: SAMPLE_USER,
            }),
            { status: 200 },
          );
        }

        if (url.endsWith("/api/proxy/chat/completions")) {
          proxyAttempt += 1;
          if (proxyAttempt === 1) {
            return new Response(
              JSON.stringify({ error: { code: "unauthorized", message: "Expired" } }),
              { status: 401 },
            );
          }
          return new Response(
            makeSseStream([
              'event: delta\ndata: {"type":"delta","text":"OK"}\n\n',
              'event: done\ndata: {"type":"done","finishReason":"stop"}\n\n',
            ]),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          );
        }

        if (url.endsWith("/api/auth/logout")) {
          logoutAttempt += 1;
          if (logoutAttempt === 1) {
            return new Response(
              JSON.stringify({ error: { code: "unauthorized", message: "Expired" } }),
              { status: 401 },
            );
          }
          return new Response(null, { status: 204 });
        }

        return new Response(null, { status: 204 });
      }),
    );

    // 1. JSON mutating call: 401 -> refresh (csrf-v1 -> csrf-v2) -> retry with csrf-v2
    await adapter.syncPush({
      idempotencyKey: "idem-00000001",
      syncEpoch: "ep-1",
      lastSyncedCursor: 4,
      conversations: [],
      messages: [],
    });
    expect(calls.slice(0, 3)).toEqual([
      { url: "https://omnispark.example/api/sync/push", csrf: "csrf-v1" },
      { url: "https://omnispark.example/api/auth/web/refresh", csrf: "csrf-v1" },
      { url: "https://omnispark.example/api/sync/push", csrf: "csrf-v2" },
    ]);

    // 2. Proxy SSE call: 401 -> refresh (csrf-v2 -> csrf-v3) -> retry with csrf-v3
    const sseTexts: string[] = [];
    for await (const ev of adapter.streamChat(
      SAMPLE_PROVIDER,
      {
        providerId: SAMPLE_PROVIDER.id,
        modelId: "gpt-5.4-mini",
        messages: [{ role: "user", content: "hi", attachmentIds: [] }],
        enableNativeWebSearch: false,
      },
      new AbortController().signal,
    )) {
      if (ev.type === "delta" && ev.text) sseTexts.push(ev.text);
    }
    expect(sseTexts).toEqual(["OK"]);
    expect(calls.slice(3, 6)).toEqual([
      { url: "https://omnispark.example/api/proxy/chat/completions", csrf: "csrf-v2" },
      { url: "https://omnispark.example/api/auth/web/refresh", csrf: "csrf-v2" },
      { url: "https://omnispark.example/api/proxy/chat/completions", csrf: "csrf-v3" },
    ]);

    // 3. Logout with expired os_at (API.md §2): 401 -> web/refresh (csrf-v3 -> csrf-v4) -> retry logout (204)
    await adapter.logout();
    expect(calls.slice(6, 9)).toEqual([
      { url: "https://omnispark.example/api/auth/logout", csrf: "csrf-v3" },
      { url: "https://omnispark.example/api/auth/web/refresh", csrf: "csrf-v3" },
      { url: "https://omnispark.example/api/auth/logout", csrf: "csrf-v4" },
    ]);
  });

  it("uses POST /api/providers for create (201 unwrapped) and PUT /api/providers/:id for edit (200 unwrapped)", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-prov-1");
    const calls: Array<{ method: string; url: string }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ method, url });
        if (method === "POST" && url.endsWith("/api/providers")) {
          return new Response(JSON.stringify(SAMPLE_PROVIDER), { status: 201 });
        }
        if (method === "PUT" && url.endsWith(`/api/providers/${SAMPLE_PROVIDER.id}`)) {
          return new Response(
            JSON.stringify({ ...SAMPLE_PROVIDER, name: "Renamed OpenAI" }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 404 });
      }),
    );

    const created = await adapter.upsertProvider({
      name: "Primary OpenAI",
      kind: "openai_compatible",
      routeMode: "vps_proxy",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-synth-create-1234",
      models: SAMPLE_PROVIDER.models,
      sharedWithMembers: true,
      sharedModelIds: ["gpt-5.4-mini"],
    });
    expect(created.id).toBe(SAMPLE_PROVIDER.id);

    const updated = await adapter.upsertProvider({
      id: SAMPLE_PROVIDER.id,
      name: "Renamed OpenAI",
      kind: "openai_compatible",
      routeMode: "vps_proxy",
      baseUrl: "https://api.openai.com/v1",
      models: SAMPLE_PROVIDER.models,
      sharedWithMembers: true,
      sharedModelIds: ["gpt-5.4-mini"],
    });
    expect(updated.id).toBe(SAMPLE_PROVIDER.id);
    expect(updated.name).toBe("Renamed OpenAI");

    expect(calls).toEqual([
      { method: "POST", url: "https://omnispark.example/api/providers" },
      { method: "PUT", url: `https://omnispark.example/api/providers/${SAMPLE_PROVIDER.id}` },
    ]);
  });

  it("matches all authoritative admin routes, 204 empty responses, device decision { status }, and same-origin attachment content URL", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-admin-1");

    const calls: Array<{ method: string; url: string; body: BodyInit | null | undefined }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        calls.push({ method, url, body: init?.body });

        if (method === "GET" && url.endsWith("/api/admin/users")) {
          return new Response(JSON.stringify({ users: [SAMPLE_USER, SAMPLE_MEMBER] }), {
            status: 200,
          });
        }
        if (method === "POST" && url.endsWith(`/api/admin/users/${SAMPLE_MEMBER.id}/access-key`)) {
          return new Response(
            JSON.stringify({
              user: SAMPLE_MEMBER,
              accessKeyOnce: "osk_synth_rotated_access_key_1234567890",
            }),
            { status: 200 },
          );
        }
        if (
          (method === "POST" && url.endsWith(`/api/admin/users/${SAMPLE_MEMBER.id}/disable`)) ||
          (method === "POST" && url.endsWith(`/api/admin/users/${SAMPLE_MEMBER.id}/enable`)) ||
          (method === "DELETE" && url.endsWith("/api/providers/prov-vps-01")) ||
          (method === "DELETE" && url.endsWith("/api/admin/invites/inv-01")) ||
          (method === "DELETE" && url.endsWith("/api/auth/devices/dev-old-01"))
        ) {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/admin/backup/r2")) {
          return new Response(
            JSON.stringify({
              key: "backups/omnispark-20261129160000.db.gz.enc",
              sizeBytes: 42_112,
              createdAt: 1_700_000_010_000,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/api/auth/device/decision")) {
          return new Response(JSON.stringify({ status: "approved" }), { status: 200 });
        }
        if (method === "GET" && url.endsWith("/api/attachments/att-img-1/url")) {
          return new Response(
            JSON.stringify({
              url: "https://omnispark.example/api/attachments/att-img-1/content?d=dev-web-1&exp=1900000000000&sig=deadbeef",
              expiresAt: 1_900_000_000_000,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { code: "not_found", message: "nope" } }), {
          status: 404,
        });
      }),
    );

    const users = await adapter.listMembers();
    expect(users.map((u) => u.id)).toEqual([SAMPLE_USER.id, SAMPLE_MEMBER.id]);

    const rotated = await adapter.rotateMemberKey(SAMPLE_MEMBER.id);
    expect(rotated.accessKeyOnce).toMatch(/^osk_/);

    await expect(adapter.setMemberDisabled(SAMPLE_MEMBER.id, true)).resolves.toBeUndefined();
    await expect(adapter.setMemberDisabled(SAMPLE_MEMBER.id, false)).resolves.toBeUndefined();

    const backup = await adapter.triggerBackup();
    expect(backup).toEqual({
      key: "backups/omnispark-20261129160000.db.gz.enc",
      snapshotKey: "backups/omnispark-20261129160000.db.gz.enc",
      sizeBytes: 42_112,
      createdAt: 1_700_000_010_000,
    });

    await expect(adapter.deleteProvider("prov-vps-01")).resolves.toBeUndefined();
    await expect(adapter.revokeInvite("inv-01")).resolves.toBeUndefined();
    await expect(adapter.revokeDevice("dev-old-01")).resolves.toBeUndefined();

    await expect(
      adapter.decideDeviceCode({ userCode: "PAIR88", decision: "approve" }),
    ).resolves.toBeUndefined();

    const readUrl = await adapter.getAttachmentReadUrl("att-img-1");
    expect(readUrl.url).toContain("/api/attachments/att-img-1/content?");
    expect(SafeHttpUrlSchema.safeParse(readUrl.url).success).toBe(true);

    // Ensure DELETE and 204 empty POST calls do not transmit spurious JSON bodies
    const deleteCalls = calls.filter((c) => c.method === "DELETE");
    expect(deleteCalls).toHaveLength(3);
    for (const c of deleteCalls) {
      expect(c.body).toBeUndefined();
    }
  });

  it("never lets Web call POST /api/auth/device/start and hides the 6-digit pairing login tab on Web (while keeping it on native)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const realAdapter = new RealBackendAdapter("https://omnispark.example");
    await expect(
      realAdapter.startDeviceCode({ deviceName: "Safari Web", platform: "web" }),
    ).rejects.toThrow(OmniSparkHttpError);
    expect(fetchSpy).not.toHaveBeenCalled();

    const mockAdapter = new MockBackendAdapter();
    await expect(
      mockAdapter.startDeviceCode({ deviceName: "Safari Web", platform: "web" }),
    ).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });

    // Web AuthScreen hides #auth-tab-device
    useAppStore.setState((s) => ({
      capabilities: { ...s.capabilities, platform: "web" },
    }));
    const { unmount } = render(<AuthScreen />);
    expect(screen.getByRole("tab", { name: "OAuth 授权" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Access Key" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "6位配对码" })).toBeNull();
    unmount();

    // Native (iOS/Android/macOS) AuthScreen shows #auth-tab-device
    useAppStore.setState((s) => ({
      capabilities: { ...s.capabilities, platform: "ios" },
    }));
    render(<AuthScreen />);
    expect(screen.getByRole("tab", { name: "6位配对码" })).toBeInTheDocument();
  });

  it("defaults to RealBackendAdapter when VITE_USE_MOCK is unset so production artifacts never enter Mock workspace (GPT Item #1)", () => {
    expect(isMockModeEnabled({ PROD: true })).toBe(false);
    expect(isMockModeEnabled({ PROD: false })).toBe(false);
    expect(isMockModeEnabled({ VITE_USE_MOCK: "", PROD: true })).toBe(false);
    expect(isMockModeEnabled({ VITE_USE_MOCK: "false", PROD: true })).toBe(false);
    expect(isMockModeEnabled({ VITE_USE_MOCK: "0", PROD: false })).toBe(false);
    expect(isMockModeEnabled({ VITE_USE_MOCK: "true", PROD: false })).toBe(true);
    expect(isMockModeEnabled({ VITE_USE_MOCK: "1", PROD: false })).toBe(true);
    expect(backendAdapter.isMock).toBe(false);
  });

  it("constructs Web logout headers inside authTransitionTail so overlapping refresh rotation pairs live os_csrf and preserves subsequent Session B login (GPT Item #2)", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-a-1");
    sessionStorageVault.setWebSession({
      user: SAMPLE_USER,
      deviceId: "dev-a-web",
      expiresAt: Date.now() + 900_000,
    });

    let resolveRefresh!: (resp: Response) => void;
    const refreshDeferred = new Promise<Response>((res) => {
      resolveRefresh = res;
    });
    const wireLog: Array<{ url: string; csrf: string | undefined }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        wireLog.push({ url, csrf: headers["X-CSRF-Token"] });

        if (url.endsWith("/api/auth/web/refresh")) {
          return refreshDeferred;
        }
        if (url.endsWith("/api/auth/logout")) {
          // Backend enforces strict match against live os_csrf cookie ("csrf-a-2")
          const currentCookie = document.cookie
            .split(";")
            .map((p) => p.trim())
            .find((p) => p.startsWith("os_csrf="))
            ?.slice("os_csrf=".length);
          if (headers["X-CSRF-Token"] !== currentCookie) {
            return new Response(
              JSON.stringify({ error: { code: "csrf_failed", message: "CSRF mismatch" } }),
              { status: 403 },
            );
          }
          clearCsrfCookie();
          return new Response(null, { status: 204 });
        }
        if (url.endsWith("/api/auth/key/login")) {
          setCsrfCookie("csrf-b-1");
          return new Response(
            JSON.stringify({
              user: SAMPLE_MEMBER,
              deviceId: "dev-b-web",
              expiresAt: Date.now() + 900_000,
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 404 });
      }),
    );

    // 1. Session A starts /api/auth/web/refresh with csrf-a-1
    const refreshTaskA = adapter.refreshSession();
    await Promise.resolve();
    await Promise.resolve();
    expect(wireLog).toEqual([
      { url: "https://omnispark.example/api/auth/web/refresh", csrf: "csrf-a-1" },
    ]);

    // 2. While refresh is still on the wire, Session A calls logout() AND Session B immediately starts login!
    const logoutTaskA = adapter.logout();
    const loginTaskB = adapter.loginWithAccessKey({
      accessKey: "osk_synth_session_b_key_1234567890",
      deviceName: "Session B Browser",
      platform: "web",
    });

    // Neither logout nor login has raced ahead of the overlapping refresh
    await Promise.resolve();
    expect(wireLog).toHaveLength(1);

    // 3. Overlapping refresh finishes on wire and browser applies rotated Set-Cookie: os_csrf=csrf-a-2
    setCsrfCookie("csrf-a-2");
    resolveRefresh(
      new Response(
        JSON.stringify({
          user: SAMPLE_USER,
          deviceId: "dev-a-web",
          expiresAt: Date.now() + 900_000,
        }),
        { status: 200 },
      ),
    );

    await expect(refreshTaskA).rejects.toMatchObject({ code: "session_superseded" });
    await expect(logoutTaskA).resolves.toBeUndefined();
    const sessionB = await loginTaskB;

    // Logout MUST have read LIVE csrf-a-2 (not stale csrf-a-1) and settled strictly before Session B login!
    expect(wireLog).toEqual([
      { url: "https://omnispark.example/api/auth/web/refresh", csrf: "csrf-a-1" },
      { url: "https://omnispark.example/api/auth/logout", csrf: "csrf-a-2" },
      { url: "https://omnispark.example/api/auth/key/login", csrf: undefined },
    ]);
    expect(sessionB.user.id).toBe(SAMPLE_MEMBER.id);
    expect(sessionStorageVault.getWebSession()?.user.id).toBe(SAMPLE_MEMBER.id);
  });

  it("recovers from mid-flight 403 csrf_failed rotation during Web logout and rejects when server logout cannot be confirmed while keeping subsequent Session B intact (GPT Item #2)", async () => {
    const adapter = new RealBackendAdapter("https://omnispark.example");
    setCsrfCookie("csrf-rot-1");

    const seenLogoutCsrf: Array<string | undefined> = [];
    let attempt = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url.endsWith("/api/auth/logout")) {
          attempt += 1;
          seenLogoutCsrf.push(headers["X-CSRF-Token"]);
          if (attempt === 1) {
            // Simulate concurrent tab/late response rotating os_csrf right during logout RTT
            setCsrfCookie("csrf-rot-2");
            return new Response(
              JSON.stringify({ error: { code: "csrf_failed", message: "CSRF rotated" } }),
              { status: 403 },
            );
          }
          if (attempt === 2 && headers["X-CSRF-Token"] === "csrf-rot-2") {
            return new Response(null, { status: 204 });
          }
          // Subcase 2: persistent 403 csrf_failed with no rotation -> MUST reject!
          if (attempt === 3) {
            return new Response(
              JSON.stringify({ error: { code: "csrf_failed", message: "Invalid CSRF" } }),
              { status: 403 },
            );
          }
          // Subcase 3: 401 -> refresh ok -> retry logout returns 500 -> MUST reject!
          if (attempt === 4) {
            return new Response(
              JSON.stringify({ error: { code: "unauthorized", message: "Expired" } }),
              { status: 401 },
            );
          }
          return new Response(
            JSON.stringify({ error: { code: "internal", message: "Server down" } }),
            { status: 500 },
          );
        }
        if (url.endsWith("/api/auth/web/refresh")) {
          setCsrfCookie("csrf-rot-4");
          return new Response(
            JSON.stringify({
              user: SAMPLE_USER,
              deviceId: "dev-a-web",
              expiresAt: Date.now() + 900_000,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/auth/key/login")) {
          return new Response(
            JSON.stringify({
              user: SAMPLE_MEMBER,
              deviceId: "dev-b-web",
              expiresAt: Date.now() + 900_000,
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 404 });
      }),
    );

    // 1. Mid-flight 403 csrf_failed with cookie rotation -> retries with csrf-rot-2 and confirms 204
    await expect(adapter.logout()).resolves.toBeUndefined();
    expect(seenLogoutCsrf.slice(0, 2)).toEqual(["csrf-rot-1", "csrf-rot-2"]);

    // 2. Persistent 403 csrf_failed with unchanged cookie -> rejects instead of silently succeeding
    setCsrfCookie("csrf-rot-3");
    await expect(adapter.logout()).rejects.toMatchObject({
      status: 403,
      code: "csrf_failed",
    });

    // 3. Retry after 401 refresh returns 500 -> rejects AND queued subsequent Session B login still succeeds intact!
    const failedLogout = adapter.logout();
    const loginB = adapter.loginWithAccessKey({
      accessKey: "osk_synth_session_b_key_9876543210",
      deviceName: "Session B After Failed Logout",
      platform: "web",
    });
    await expect(failedLogout).rejects.toMatchObject({
      status: 500,
      code: "internal",
    });
    const sessionB = await loginB;
    expect(sessionB.user.id).toBe(SAMPLE_MEMBER.id);
    expect(sessionStorageVault.getWebSession()?.user.id).toBe(SAMPLE_MEMBER.id);
  });
});
