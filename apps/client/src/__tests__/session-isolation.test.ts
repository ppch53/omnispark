import type {
  Conversation,
  ListProvidersResponse,
  PromoteSelectionResponse,
  SyncPullResponse,
  User,
} from "@omnispark/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetSecureCredentialBackendForTests,
  sessionStorageVault,
} from "../lib/local-vault.js";
import {
  MockBackendAdapter,
  nativeBridge,
  type RealtimeCallbacks,
  type SyncStateSnapshot,
} from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConv(id: string, title: string, version: number): Conversation {
  return {
    id,
    type: "chat",
    title,
    providerId: "prov-a",
    modelId: "gpt-5.4-mini",
    pinned: false,
    expiresAt: null,
    promotedAt: null,
    sourcePlatform: "web",
    sourceApp: null,
    selectionPresetId: null,
    version,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + version,
    deletedAt: null,
    purgedAt: null,
  };
}

describe("Cross-account cache & async callback isolation (GPT Blocker #1)", () => {
  const userA: User = {
    id: "user-alpha",
    email: "alpha@example.com",
    displayName: "Alpha",
    avatarUrl: null,
    role: "admin",
    disabled: false,
    createdAt: 1_700_000_000_000,
  };

  const userB: User = {
    id: "user-beta",
    email: "beta@example.com",
    displayName: "Beta",
    avatarUrl: null,
    role: "member",
    disabled: false,
    createdAt: 1_700_000_000_000,
  };

  beforeEach(() => {
    window.localStorage.clear();
    resetSecureCredentialBackendForTests();
    sessionStorageVault.purgeAllSessionData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("isolates per-user caches under identical syncEpoch and discards delayed User A syncPull, listProviders, WS, and promote responses after switching to User B", async () => {
    const SHARED_DB_EPOCH = "epoch-shared-db-same-epoch";

    // Pre-populate User A's persisted snapshot (same syncEpoch as User B!) and a legacy global key
    const userASnapshot: SyncStateSnapshot = {
      localEpoch: SHARED_DB_EPOCH,
      localCursor: 15,
      serverTimeOffsetMs: 0,
      conversations: {
        "conv-alpha-secret": makeConv("conv-alpha-secret", "Alpha Confidential", 15),
      },
      messagesByConversation: {},
      orphanMessages: {},
      preferences: null,
      pendingBatches: [
        {
          idempotencyKey: "alpha-pending-1",
          syncEpoch: SHARED_DB_EPOCH,
          lastSyncedCursor: 15,
          conversations: {
            "conv-alpha-draft": {
              id: "conv-alpha-draft",
              baseVersion: null,
              createType: "chat",
              title: "Alpha Offline Draft",
              updatedAt: 1_700_000_000_015,
            },
          },
          messages: {},
          preferences: null,
          frozen: false,
        },
      ],
      isolatedStaleBatchesCount: 0,
      isSyncing: false,
    };
    sessionStorageVault.setSyncSnapshot(userA.id, userASnapshot);
    window.localStorage.setItem(
      "omnispark.sync_cache.v1",
      JSON.stringify(userASnapshot),
    );

    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");

    const delayedSyncPullA = createDeferred<SyncPullResponse>();
    const delayedProvidersA = createDeferred<ListProvidersResponse>();
    const delayedPromoteA = createDeferred<PromoteSelectionResponse>();

    let capturedWsCallbacksA: RealtimeCallbacks | null = null;
    let activeUserTag: "A" | "B" = "A";
    let providerCallIndex = 0;

    vi.spyOn(mock, "getMe").mockResolvedValue(null);
    vi.spyOn(mock, "listProviders").mockImplementation(async () => {
      providerCallIndex += 1;
      if (providerCallIndex === 1) {
        // Initial User A provider load
        return {
          providers: [
            {
              id: "prov-alpha-private",
              isShared: false,
              name: "Alpha Private Key Provider",
              kind: "openai_compatible",
              routeMode: "vps_proxy",
              baseUrl: "https://alpha-private.example/v1",
              hasApiKey: true,
              apiKeyHint: "sk-a…9999",
              models: [
                {
                  id: "gpt-5.4-pro",
                  label: "GPT-5.4 Pro",
                  supportsVision: true,
                  supportsNativeWebSearch: false,
                  supportsReasoning: true,
                },
              ],
              sharedWithMembers: false,
              sharedModelIds: [],
              updatedAt: 1_700_000_000_000,
            },
          ],
        };
      }
      if (providerCallIndex === 2) {
        // Delayed refreshProviders triggered for User A right before switching!
        return delayedProvidersA.promise;
      }
      // User B's legitimate shared provider list
      return {
        providers: [
          {
            id: "prov-shared-beta",
            isShared: true,
            name: "Shared Family Pool",
            kind: "openai_compatible",
            routeMode: "vps_proxy",
            models: [
              {
                id: "gpt-5.4-mini",
                label: "GPT-5.4 Mini",
                supportsVision: true,
                supportsNativeWebSearch: false,
                supportsReasoning: false,
              },
            ],
            updatedAt: 1_700_000_000_000,
          },
        ],
      };
    });

    vi.spyOn(mock, "syncPull").mockImplementation(async () => {
      if (activeUserTag === "A") {
        return delayedSyncPullA.promise;
      }
      return {
        mode: "full",
        syncEpoch: SHARED_DB_EPOCH,
        snapshotCursor: 5,
        nextCursor: 5,
        minValidCursor: 0,
        resetRequired: false,
        serverTime: Date.now(),
        hasMore: false,
        conversations: [makeConv("conv-beta-home", "Beta Workspace", 5)],
        messages: [],
        preferences: null,
      };
    });

    vi.spyOn(mock, "promoteSelection").mockImplementation(
      () => delayedPromoteA.promise,
    );

    vi.spyOn(mock, "connectRealtime").mockImplementation((cb) => {
      if (activeUserTag === "A") {
        capturedWsCallbacksA = cb;
      }
      return {
        sendAck: vi.fn(),
        disconnect: vi.fn(),
      };
    });

    const bridgePromoteSpy = vi.spyOn(nativeBridge, "promoteSelectionToMainWindow");

    // 1. Boot store cleanly and establish User A session
    await useAppStore.getState().boot(mock);
    await useAppStore.getState().completeAuthenticatedSession(userA, "dev-alpha");

    expect(useAppStore.getState().sync.conversations["conv-alpha-secret"]).toBeDefined();
    expect(useAppStore.getState().providers[0]?.id).toBe("prov-alpha-private");

    // 2. Trigger 3 concurrent in-flight requests for User A:
    //    (a) WS auth:ok triggering delayed syncPull delta
    capturedWsCallbacksA!.onFrame({
      type: "auth:ok",
      userId: userA.id,
      deviceId: "dev-alpha",
      syncEpoch: SHARED_DB_EPOCH,
      latestCursor: 20,
      minValidCursor: 0,
      serverTime: Date.now(),
    });
    //    (b) Delayed refreshProviders for User A
    const staleRefreshTask = useAppStore.getState().refreshProviders();
    //    (c) Delayed promoteSelection for User A
    const stalePromoteTask = useAppStore
      .getState()
      .promoteSelectionConversation("sel-alpha-99", {
        fromFloatingSelectionWindow: true,
      });

    // 3. Switch to User B (same DB syncEpoch, different authenticated userId)
    activeUserTag = "B";
    await useAppStore.getState().completeAuthenticatedSession(userB, "dev-beta");

    // Assert User B's IMMEDIATE first-screen UI has ZERO User A conversations, batches, or providers!
    const stateBInitial = useAppStore.getState();
    expect(stateBInitial.user?.id).toBe(userB.id);
    expect(stateBInitial.sync.conversations["conv-alpha-secret"]).toBeUndefined();
    expect(stateBInitial.sync.pendingBatches).toHaveLength(0);
    expect(stateBInitial.activeConversationId).not.toBe("conv-alpha-secret");
    expect(stateBInitial.providers.map((p) => p.id)).toEqual(["prov-shared-beta"]);

    // 4. Now resolve ALL delayed responses from User A's previous session AND emit a stale WS delta on User A's callback!
    delayedSyncPullA.resolve({
      mode: "delta",
      syncEpoch: SHARED_DB_EPOCH,
      snapshotCursor: null,
      nextCursor: 20,
      minValidCursor: 0,
      resetRequired: false,
      serverTime: Date.now(),
      hasMore: false,
      conversations: [makeConv("conv-alpha-delayed", "Alpha Delayed Leak", 20)],
      messages: [],
      preferences: null,
    });
    delayedProvidersA.resolve({
      providers: [
        {
          id: "prov-alpha-delayed-leak",
          isShared: false,
          name: "Leaked Alpha Provider",
          kind: "anthropic",
          routeMode: "vps_proxy",
          baseUrl: "https://leak.example",
          hasApiKey: true,
          apiKeyHint: "sk-l…0000",
          models: [
            {
              id: "claude-leak",
              label: "Leak",
              supportsVision: false,
              supportsNativeWebSearch: false,
              supportsReasoning: false,
            },
          ],
          sharedWithMembers: false,
          sharedModelIds: [],
          updatedAt: Date.now(),
        },
      ],
    });
    delayedPromoteA.resolve({
      conversation: makeConv("sel-alpha-99", "Alpha Promoted Late", 21),
      latestCursor: 21,
    });
    capturedWsCallbacksA!.onFrame({
      type: "sync:delta",
      fromCursor: 15,
      cursor: 16,
      conversations: [makeConv("conv-alpha-ws-late", "Late WS Leak", 16)],
      messages: [],
      preferences: null,
    });

    await Promise.all([staleRefreshTask, stalePromoteTask]);
    await new Promise((r) => setTimeout(r, 10));

    // 5. Assert User B's state, persisted cache, providers, and IPC log are 100% clean of User A data!
    const finalStateB = useAppStore.getState();
    expect(finalStateB.user?.id).toBe(userB.id);
    expect(finalStateB.sync.conversations["conv-alpha-secret"]).toBeUndefined();
    expect(finalStateB.sync.conversations["conv-alpha-delayed"]).toBeUndefined();
    expect(finalStateB.sync.conversations["conv-alpha-ws-late"]).toBeUndefined();
    expect(finalStateB.sync.conversations["sel-alpha-99"]).toBeUndefined();
    expect(finalStateB.providers.map((p) => p.id)).toEqual(["prov-shared-beta"]);
    expect(bridgePromoteSpy).not.toHaveBeenCalled();

    const cachedB = sessionStorageVault.getSyncSnapshot<SyncStateSnapshot>(userB.id);
    expect(cachedB?.conversations["conv-alpha-delayed"]).toBeUndefined();
    expect(cachedB?.conversations["conv-alpha-secret"]).toBeUndefined();
  });

  it("immediately wipes caches and discards delayed syncPull responses on logout / device revocation", async () => {
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");

    const delayedPull = createDeferred<SyncPullResponse>();
    let wsCb: RealtimeCallbacks | null = null;
    vi.spyOn(mock, "getMe").mockResolvedValue(null);
    vi.spyOn(mock, "syncPull").mockImplementation(() => delayedPull.promise);
    vi.spyOn(mock, "connectRealtime").mockImplementation((cb) => {
      wsCb = cb;
      return { sendAck: vi.fn(), disconnect: vi.fn() };
    });

    await useAppStore.getState().boot(mock);
    await useAppStore.getState().completeAuthenticatedSession(userA, "dev-alpha");

    wsCb!.onFrame({
      type: "auth:ok",
      userId: userA.id,
      deviceId: "dev-alpha",
      syncEpoch: "epoch-revoked-test",
      latestCursor: 10,
      minValidCursor: 0,
      serverTime: Date.now(),
    });

    // Simulate server revoking device via WS
    wsCb!.onStatusChange?.("revoked");
    await new Promise((r) => setTimeout(r, 10));

    expect(useAppStore.getState().user).toBeNull();
    expect(sessionStorageVault.getSyncSnapshot(userA.id)).toBeNull();

    // Delayed syncPull resolves AFTER revocation -> must NOT re-populate cache or store!
    delayedPull.resolve({
      mode: "full",
      syncEpoch: "epoch-revoked-test",
      snapshotCursor: 10,
      nextCursor: 10,
      minValidCursor: 0,
      resetRequired: false,
      serverTime: Date.now(),
      hasMore: false,
      conversations: [makeConv("conv-after-revoke", "Ghost After Revoke", 10)],
      messages: [],
      preferences: null,
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(useAppStore.getState().sync.conversations["conv-after-revoke"]).toBeUndefined();
    expect(sessionStorageVault.getSyncSnapshot(userA.id)).toBeNull();
  });

  it("RealBackendAdapter discards delayed 401 from Session A after switching to Session B without refreshing, retrying with Session B creds, or purging Session B", async () => {
    const { RealBackendAdapter } = await import("../services/index.js");
    const adapter = new RealBackendAdapter("https://api.omnispark.test");

    sessionStorageVault.setNativeTokens({
      accessToken: "tok-alpha-old",
      refreshToken: "rt-alpha-old",
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-alpha",
      user: userA,
    });

    const delayed401 = createDeferred<Response>();
    const fetchCalls: Array<{ url: string; auth: string | null }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        fetchCalls.push({ url, auth: headers.Authorization ?? null });
        if (url.endsWith("/api/providers") && headers.Authorization === "Bearer tok-alpha-old") {
          return delayed401.promise;
        }
        return new Response(JSON.stringify({ providers: [] }), { status: 200 });
      }),
    );

    // 1. Session A starts GET /api/providers
    const staleProvidersTask = adapter.listProviders();
    await Promise.resolve();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.auth).toBe("Bearer tok-alpha-old");

    // 2. Switch to Session B -> advances adapter session generation & sets Session B tokens
    adapter.advanceSessionGeneration();
    sessionStorageVault.setNativeTokens({
      accessToken: "tok-beta-active",
      refreshToken: "rt-beta-active",
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-beta",
      user: userB,
    });

    // 3. Delayed 401 response arrives for Session A's old request (even if transport ignores abort signal)
    delayed401.resolve(
      new Response(
        JSON.stringify({
          error: { code: "unauthorized", message: "Expired token", retryable: false },
        }),
        { status: 401 },
      ),
    );

    await expect(staleProvidersTask).rejects.toMatchObject({
      code: "session_superseded",
    });

    // ZERO /refresh call, ZERO retry with Session B's token, and Session B's tokens remain intact!
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls.some((c) => c.url.includes("/refresh"))).toBe(false);
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe("tok-beta-active");
  });

  it("RealBackendAdapter discards delayed refreshSession response from Session A after switching to Session B", async () => {
    const { RealBackendAdapter } = await import("../services/index.js");
    const adapter = new RealBackendAdapter("https://api.omnispark.test");

    sessionStorageVault.setNativeTokens({
      accessToken: "tok-alpha-old-1234567890",
      refreshToken: "rt-alpha-old-1234567890abcdef",
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-alpha",
      user: userA,
    });

    const delayedRefreshA = createDeferred<Response>();
    let refreshFetchStarted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/auth/refresh")) {
          refreshFetchStarted = true;
          return delayedRefreshA.promise;
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    // 1. Session A starts refreshSession
    const staleRefreshTask = adapter.refreshSession();
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshFetchStarted).toBe(true);

    // 2. Switch to Session B before refresh finishes
    adapter.advanceSessionGeneration();
    sessionStorageVault.setNativeTokens({
      accessToken: "tok-beta-fresh-1234567890",
      refreshToken: "rt-beta-fresh-1234567890abcdef",
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-beta",
      user: userB,
    });

    // 3. Late refresh response for Session A resolves -> MUST NOT overwrite Session B's tokens!
    delayedRefreshA.resolve(
      new Response(
        JSON.stringify({
          accessToken: "tok-alpha-rotated-stale-1234567890",
          refreshToken: "rt-alpha-rotated-stale-1234567890",
          expiresAt: Date.now() + 900_000,
          deviceId: "dev-alpha",
          user: userA,
        }),
        { status: 200 },
      ),
    );

    await expect(staleRefreshTask).rejects.toMatchObject({
      code: "session_superseded",
    });
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe(
      "tok-beta-fresh-1234567890",
    );
    expect(sessionStorageVault.getNativeTokens()?.user.id).toBe(userB.id);
  });

  it("RealBackendAdapter serializes Web Cookie logout before subsequent login and never wipes new session in logout finally", async () => {
    const { RealBackendAdapter } = await import("../services/index.js");
    const adapter = new RealBackendAdapter("https://api.omnispark.test");

    sessionStorageVault.setWebSession({
      user: userA,
      deviceId: "dev-alpha-web",
      expiresAt: Date.now() + 900_000,
    });

    const delayedLogout = createDeferred<Response>();
    const wireOrder: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/auth/logout")) {
          wireOrder.push("POST /api/auth/logout");
          return delayedLogout.promise;
        }
        if (url.endsWith("/api/auth/key/login")) {
          wireOrder.push("POST /api/auth/key/login");
          return new Response(
            JSON.stringify({
              user: userB,
              deviceId: "dev-beta-web",
              expiresAt: Date.now() + 900_000,
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    // 1. Start slow Web Cookie logout for Session A
    const logoutTask = adapter.logout();
    // Local session is wiped synchronously BEFORE wire logout completes
    expect(sessionStorageVault.getWebSession()).toBeNull();

    // 2. Immediately start Web Cookie login for Session B while logout HTTP is still in flight
    const loginBTask = adapter.loginWithAccessKey({
      accessKey: "omni_synth_beta_key_1234567890",
      deviceName: "Beta Browser",
      platform: "web",
    });

    await Promise.resolve();
    await Promise.resolve();
    // Serialized Web Cookie transition: login MUST wait until logout settles so Set-Cookie cannot race!
    expect(wireOrder).toEqual(["POST /api/auth/logout"]);

    // 3. Finish logout -> login proceeds strictly afterward and Session B survives intact!
    delayedLogout.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const [, sessionB] = await Promise.all([logoutTask, loginBTask]);
    expect(wireOrder).toEqual(["POST /api/auth/logout", "POST /api/auth/key/login"]);
    expect(sessionB.user.id).toBe(userB.id);
    expect(sessionStorageVault.getWebSession()?.user.id).toBe(userB.id);
  });
});
