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
});
