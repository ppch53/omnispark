import type {
  Conversation,
  Message,
  SyncPullQuery,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
} from "@omnispark/shared";
import { describe, expect, it, vi } from "vitest";
import {
  OmniSparkHttpError,
  SyncEngine,
  type SyncStateSnapshot,
} from "../services/index.js";

function makeChatConv(id: string, version: number, title = "Chat"): Conversation {
  return {
    id,
    type: "chat",
    title,
    providerId: "prov-1",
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

function makeMsg(id: string, convId: string, version: number, text: string): Message {
  return {
    id,
    conversationId: convId,
    role: "user",
    contentMarkdown: text,
    richDocJson: null,
    quote: null,
    attachments: [],
    reasoning: null,
    citations: [],
    modelId: null,
    status: "done",
    errorMessage: null,
    version,
    createdAt: 1_700_000_000_000 + version,
    updatedAt: 1_700_000_000_000 + version,
    deletedAt: null,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SyncEngine CONTRACT §4 state machine & GPT Blocker #2 regression suite", () => {
  it("triggers mode=full multi-page reset on auth:ok snapshot rollback and isolates stale offline batches", async () => {
    const pullCalls: SyncPullQuery[] = [];

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      pullCalls.push(q);
      if (q.mode === "full" && q.cursor === 0) {
        return {
          mode: "full",
          syncEpoch: "epoch-new-restored",
          snapshotCursor: 25,
          nextCursor: 12,
          minValidCursor: 10,
          resetRequired: false,
          serverTime: 1_700_000_100_000,
          hasMore: true,
          conversations: [],
          messages: [makeMsg("m-orphan-1", "c-parent-1", 11, "Orphan arrived first")],
          preferences: null,
        };
      }
      if (q.mode === "full" && q.cursor === 12) {
        expect(q.syncEpoch).toBe("epoch-new-restored");
        expect(q.snapshotCursor).toBe(25);
        return {
          mode: "full",
          syncEpoch: "epoch-new-restored",
          snapshotCursor: 25,
          nextCursor: 25,
          minValidCursor: 10,
          resetRequired: false,
          serverTime: 1_700_000_100_100,
          hasMore: false,
          conversations: [makeChatConv("c-parent-1", 24, "Restored Parent")],
          messages: [],
          preferences: null,
        };
      }
      return {
        mode: "delta",
        syncEpoch: "epoch-new-restored",
        snapshotCursor: null,
        nextCursor: 25,
        minValidCursor: 10,
        resetRequired: false,
        serverTime: 1_700_000_100_200,
        hasMore: false,
        conversations: [],
        messages: [],
        preferences: null,
      };
    });

    const syncPush = vi.fn();

    const engine = new SyncEngine(
      { syncPull, syncPush },
      () => undefined,
      {
        localEpoch: "epoch-old-before-rollback",
        localCursor: 99,
        serverTimeOffsetMs: 0,
        conversations: { "c-stale": makeChatConv("c-stale", 90, "Stale") },
        messagesByConversation: {},
        orphanMessages: {},
        preferences: null,
        pendingBatches: [
          {
            idempotencyKey: "stale-batch-1",
            syncEpoch: "epoch-old-before-rollback",
            lastSyncedCursor: 99,
            conversations: {
              "c-zombie": {
                id: "c-zombie",
                baseVersion: 88,
                title: "Should Not Resurrect",
                updatedAt: 1_700_000_090_000,
              },
            },
            messages: {},
            preferences: null,
            frozen: true,
          },
        ],
        isolatedStaleBatchesCount: 0,
        isSyncing: false,
      },
    );

    await engine.handleAuthOk({
      type: "auth:ok",
      userId: "u1",
      deviceId: "d1",
      syncEpoch: "epoch-new-restored",
      latestCursor: 25,
      minValidCursor: 10,
      serverTime: 1_700_000_100_000,
    });

    const snap = engine.getSnapshot();
    expect(snap.localEpoch).toBe("epoch-new-restored");
    expect(snap.localCursor).toBe(25);
    expect(snap.conversations["c-stale"]).toBeUndefined();
    expect(snap.pendingBatches).toHaveLength(0);
    expect(snap.isolatedStaleBatchesCount).toBe(1);
    expect(syncPush).not.toHaveBeenCalled();

    expect(snap.conversations["c-parent-1"]?.title).toBe("Restored Parent");
    expect(snap.messagesByConversation["c-parent-1"]?.[0]?.id).toBe("m-orphan-1");
    expect(pullCalls.map((c) => `${c.mode}:${c.cursor}`)).toEqual([
      "full:0",
      "full:12",
      "delta:25",
    ]);
  });

  it("restarts cleanly without deadlock when post-snapshot catch-up delta returns resetRequired: true", async () => {
    const pullCalls: string[] = [];
    const emittedSnapshots: SyncStateSnapshot[] = [];
    let fullAttempt = 0;

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      pullCalls.push(`${q.mode}:${q.syncEpoch ?? "none"}:${q.cursor}`);
      if (q.mode === "full") {
        fullAttempt += 1;
        if (fullAttempt === 1) {
          return {
            mode: "full",
            syncEpoch: "epoch-v1",
            snapshotCursor: 20,
            nextCursor: 20,
            minValidCursor: 0,
            resetRequired: false,
            serverTime: 1_700_000_200_000,
            hasMore: false,
            conversations: [makeChatConv("c-epoch-v1", 20, "From V1")],
            messages: [],
            preferences: null,
          };
        }
        return {
          mode: "full",
          syncEpoch: "epoch-v2",
          snapshotCursor: 40,
          nextCursor: 40,
          minValidCursor: 30,
          resetRequired: false,
          serverTime: 1_700_000_300_000,
          hasMore: false,
          conversations: [makeChatConv("c-epoch-v2", 40, "From V2")],
          messages: [],
          preferences: null,
        };
      }

      // Catch-up delta for epoch-v1 signals resetRequired -> MUST loop cleanly without self-await deadlock!
      if (q.syncEpoch === "epoch-v1") {
        return {
          mode: "delta",
          syncEpoch: "epoch-v2",
          snapshotCursor: null,
          nextCursor: 0,
          minValidCursor: 30,
          resetRequired: true,
          serverTime: 1_700_000_250_000,
          hasMore: false,
          conversations: [],
          messages: [],
          preferences: null,
        };
      }

      // Catch-up delta for epoch-v2 delivers a post-snapshot conversation at cursor 42
      return {
        mode: "delta",
        syncEpoch: "epoch-v2",
        snapshotCursor: null,
        nextCursor: 42,
        minValidCursor: 30,
        resetRequired: false,
        serverTime: 1_700_000_301_000,
        hasMore: false,
        conversations: [makeChatConv("c-post-v2", 42, "Post-Snapshot V2")],
        messages: [],
        preferences: null,
      };
    });

    const engine = new SyncEngine(
      { syncPull, syncPush: vi.fn() },
      (snap) => emittedSnapshots.push(structuredClone(snap)),
    );

    await engine.performFullReset();

    const finalSnap = engine.getSnapshot();
    expect(finalSnap.localEpoch).toBe("epoch-v2");
    expect(finalSnap.localCursor).toBe(42);
    expect(finalSnap.conversations["c-epoch-v1"]).toBeUndefined();
    expect(finalSnap.conversations["c-epoch-v2"]?.title).toBe("From V2");
    expect(finalSnap.conversations["c-post-v2"]?.title).toBe("Post-Snapshot V2");

    // Atomic publish: intermediate epoch-v1 staging data must NEVER have been emitted to UI/cache!
    expect(
      emittedSnapshots.some((s) => Boolean(s.conversations["c-epoch-v1"])),
    ).toBe(false);
    expect(pullCalls).toEqual([
      "full:none:0",
      "delta:epoch-v1:20",
      "full:none:0",
      "delta:epoch-v2:40",
    ]);
  });

  it("ignores mid-pagination WS sync:delta frames during full reset and publishes atomically after catch-up delta", async () => {
    const page2Deferred = createDeferred<SyncPullResponse>();
    const emitted: SyncStateSnapshot[] = [];

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      if (q.mode === "full" && q.cursor === 0) {
        return {
          mode: "full",
          syncEpoch: "epoch-atomic",
          snapshotCursor: 30,
          nextCursor: 15,
          minValidCursor: 0,
          resetRequired: false,
          serverTime: 1_700_000_400_000,
          hasMore: true,
          conversations: [makeChatConv("c-page-1", 15, "Page 1")],
          messages: [],
          preferences: null,
        };
      }
      if (q.mode === "full" && q.cursor === 15) {
        return page2Deferred.promise;
      }
      // Catch-up delta from snapshotCursor=30 delivers the write that happened mid-pagination
      expect(q.mode).toBe("delta");
      expect(q.cursor).toBe(30);
      return {
        mode: "delta",
        syncEpoch: "epoch-atomic",
        snapshotCursor: null,
        nextCursor: 31,
        minValidCursor: 0,
        resetRequired: false,
        serverTime: 1_700_000_400_500,
        hasMore: false,
        conversations: [makeChatConv("c-mid-write", 31, "Concurrent Write")],
        messages: [],
        preferences: null,
      };
    });

    const engine = new SyncEngine(
      { syncPull, syncPush: vi.fn() },
      (s) => emitted.push(structuredClone(s)),
    );

    const resetPromise = engine.performFullReset();
    // Wait a tick so page 1 has resolved and page 2 is in flight
    await Promise.resolve();
    await Promise.resolve();

    // While pagination is in progress, a WS sync:delta frame arrives
    await engine.handleWsDelta({
      type: "sync:delta",
      fromCursor: 30,
      cursor: 31,
      conversations: [makeChatConv("c-ws-mid", 31, "Premature WS")],
      messages: [],
      preferences: null,
    });

    // Live state must still be clean (empty, cursor 0) — neither page 1 nor mid-scan WS leaked early!
    expect(engine.getSnapshot().localCursor).toBe(0);
    expect(engine.getSnapshot().conversations["c-page-1"]).toBeUndefined();
    expect(engine.getSnapshot().conversations["c-ws-mid"]).toBeUndefined();

    // Now finish page 2 -> triggers catch-up delta from snapshotCursor=30 -> atomic publish!
    page2Deferred.resolve({
      mode: "full",
      syncEpoch: "epoch-atomic",
      snapshotCursor: 30,
      nextCursor: 30,
      minValidCursor: 0,
      resetRequired: false,
      serverTime: 1_700_000_400_200,
      hasMore: false,
      conversations: [makeChatConv("c-page-2", 30, "Page 2")],
      messages: [],
      preferences: null,
    });

    await resetPromise;

    const finalSnap = engine.getSnapshot();
    expect(finalSnap.localEpoch).toBe("epoch-atomic");
    expect(finalSnap.localCursor).toBe(31);
    expect(finalSnap.conversations["c-page-1"]?.title).toBe("Page 1");
    expect(finalSnap.conversations["c-page-2"]?.title).toBe("Page 2");
    expect(finalSnap.conversations["c-mid-write"]?.title).toBe("Concurrent Write");
    expect(finalSnap.conversations["c-ws-mid"]).toBeUndefined();
  });

  it("catches up a WS delta arriving while the final hasMore=false catch-up HTTP response is in flight, even with total silence afterward", async () => {
    const firstCatchUpDeferred = createDeferred<SyncPullResponse>();
    let deltaCalls = 0;

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      if (q.mode === "full") {
        return {
          mode: "full",
          syncEpoch: "epoch-race",
          snapshotCursor: 30,
          nextCursor: 30,
          minValidCursor: 0,
          resetRequired: false,
          serverTime: 1_700_000_450_000,
          hasMore: false,
          conversations: [makeChatConv("c-snapshot-30", 30, "Snapshot Base")],
          messages: [],
          preferences: null,
        };
      }

      deltaCalls += 1;
      if (deltaCalls === 1) {
        // First catch-up request already took its server snapshot at cursor 30 (hasMore=false),
        // but response delivery is delayed while a newer write at cursor 31 emits a WS frame!
        expect(q.cursor).toBe(30);
        return firstCatchUpDeferred.promise;
      }

      // Second catch-up triggered automatically before handoff retrieves cursor 31!
      expect(q.cursor).toBe(30);
      return {
        mode: "delta",
        syncEpoch: "epoch-race",
        snapshotCursor: null,
        nextCursor: 31,
        minValidCursor: 0,
        resetRequired: false,
        serverTime: 1_700_000_450_500,
        hasMore: false,
        conversations: [makeChatConv("c-live-31", 31, "Arrived During Final Catchup")],
        messages: [],
        preferences: null,
      };
    });

    const engine = new SyncEngine({ syncPull, syncPush: vi.fn() }, () => undefined);
    const resetTask = engine.performFullReset();

    // Advance microtasks until full pull finishes and first catch-up delta (cursor=30) is in flight
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(deltaCalls).toBe(1);

    // WS frame for cursor 31 arrives BEFORE the in-flight hasMore=false (cursor=30) response lands!
    await engine.handleWsDelta({
      type: "sync:delta",
      fromCursor: 30,
      cursor: 31,
      conversations: [makeChatConv("c-live-31", 31, "Arrived During Final Catchup")],
      messages: [],
      preferences: null,
    });
    // Still staged (not leaked early to live state)
    expect(engine.getSnapshot().localCursor).toBe(0);

    // Now deliver the stale-snapshot hasMore=false response (cursor=30) and send NO more WS frames!
    firstCatchUpDeferred.resolve({
      mode: "delta",
      syncEpoch: "epoch-race",
      snapshotCursor: null,
      nextCursor: 30,
      minValidCursor: 0,
      resetRequired: false,
      serverTime: 1_700_000_450_100,
      hasMore: false,
      conversations: [],
      messages: [],
      preferences: null,
    });

    await resetTask;

    // Engine MUST have performed one more catch-up pull and published cursor 31 with c-live-31 intact!
    expect(deltaCalls).toBe(2);
    const finalSnap = engine.getSnapshot();
    expect(finalSnap.localEpoch).toBe("epoch-race");
    expect(finalSnap.localCursor).toBe(31);
    expect(finalSnap.conversations["c-snapshot-30"]?.title).toBe("Snapshot Base");
    expect(finalSnap.conversations["c-live-31"]?.title).toBe(
      "Arrived During Final Catchup",
    );
  });

  it("freezes pending batch (syncEpoch, lastSyncedCursor, idempotencyKey) across cursor advances and replays exact batch on retry", async () => {
    const pushRequests: SyncPushRequest[] = [];
    let failFirstPush = true;

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => ({
      mode: "delta",
      syncEpoch: "epoch-1",
      snapshotCursor: null,
      nextCursor: Math.max(q.cursor, 26),
      minValidCursor: 0,
      resetRequired: false,
      serverTime: Date.now(),
      hasMore: false,
      conversations: [],
      messages: [],
      preferences: null,
    }));

    const syncPush = vi.fn(async (req: SyncPushRequest): Promise<SyncPushResponse> => {
      pushRequests.push(structuredClone(req));
      if (failFirstPush) {
        failFirstPush = false;
        throw new Error("Simulated dropped response / network timeout");
      }
      return {
        syncEpoch: "epoch-1",
        latestCursor: 26,
        serverTime: Date.now(),
        acceptedConversationIds: req.conversations.map((c) => c.id),
        acceptedMessageIds: [],
        acceptedPreferences: false,
        rejected: [],
      };
    });

    const engine = new SyncEngine(
      { syncPull, syncPush },
      () => undefined,
      {
        localEpoch: "epoch-1",
        localCursor: 10,
        serverTimeOffsetMs: 0,
        conversations: {},
        messagesByConversation: {},
        orphanMessages: {},
        preferences: null,
        pendingBatches: [],
        isolatedStaleBatchesCount: 0,
        isSyncing: false,
      },
    );

    // 1. Stage edit #1 while localCursor === 10
    engine.stageConversation(makeChatConv("c-old-edit", 0, "Created at Cursor 10"), {
      id: "c-old-edit",
      baseVersion: null,
      createType: "chat",
      title: "Created at Cursor 10",
      updatedAt: 1_700_000_500_000,
    });
    const batch1Key = engine.getSnapshot().pendingBatches[0]!.idempotencyKey;
    expect(engine.getSnapshot().pendingBatches[0]!.lastSyncedCursor).toBe(10);

    // 2. Remote WS delta advances localCursor from 10 -> 25 BEFORE batch #1 is pushed!
    await engine.handleWsDelta({
      type: "sync:delta",
      fromCursor: 10,
      cursor: 25,
      conversations: [makeChatConv("c-remote", 25, "Remote Update")],
      messages: [],
      preferences: null,
    });
    expect(engine.getSnapshot().localCursor).toBe(25);
    // Batch #1 MUST remain frozen at lastSyncedCursor=10 (NOT relabeled to 25!)
    expect(engine.getSnapshot().pendingBatches[0]!.lastSyncedCursor).toBe(10);
    expect(engine.getSnapshot().pendingBatches[0]!.frozen).toBe(true);

    // 3. Stage edit #2 at localCursor === 25 -> MUST create a separate second batch at cursor 25
    engine.stageConversation(makeChatConv("c-new-edit", 0, "Created at Cursor 25"), {
      id: "c-new-edit",
      baseVersion: null,
      createType: "chat",
      title: "Created at Cursor 25",
      updatedAt: 1_700_000_500_100,
    });
    expect(engine.getSnapshot().pendingBatches).toHaveLength(2);
    expect(engine.getSnapshot().pendingBatches[1]!.lastSyncedCursor).toBe(25);
    const batch2Key = engine.getSnapshot().pendingBatches[1]!.idempotencyKey;
    expect(batch2Key).not.toBe(batch1Key);

    // 4. First flush fails due to dropped response -> batch #1 stays intact at head
    await expect(engine.flushPushQueue()).rejects.toThrow("Simulated dropped response");
    expect(engine.getSnapshot().pendingBatches).toHaveLength(2);

    // 5. Retry flush -> replays EXACT same idempotencyKey, lastSyncedCursor=10, and payload for batch #1, then sends batch #2!
    await engine.flushPushQueue();
    expect(engine.getSnapshot().pendingBatches).toHaveLength(0);
    expect(pushRequests).toHaveLength(3);

    // Attempt 1 (dropped) and Attempt 2 (retry) MUST be byte-for-byte identical!
    expect(pushRequests[1]).toEqual(pushRequests[0]);
    expect(pushRequests[1]!.idempotencyKey).toBe(batch1Key);
    expect(pushRequests[1]!.lastSyncedCursor).toBe(10);
    expect(pushRequests[1]!.syncEpoch).toBe("epoch-1");
    expect(pushRequests[1]!.conversations.map((c) => c.id)).toEqual(["c-old-edit"]);

    // Attempt 3 is Batch #2 pinned to cursor 25
    expect(pushRequests[2]!.idempotencyKey).toBe(batch2Key);
    expect(pushRequests[2]!.lastSyncedCursor).toBe(25);
    expect(pushRequests[2]!.conversations.map((c) => c.id)).toEqual(["c-new-edit"]);
  });

  it("drops non-contiguous WS sync:delta (fromCursor !== localCursor) and pulls missing delta range", async () => {
    const syncPull = vi.fn(async (): Promise<SyncPullResponse> => ({
      mode: "delta",
      syncEpoch: "epoch-1",
      snapshotCursor: null,
      nextCursor: 15,
      minValidCursor: 0,
      resetRequired: false,
      serverTime: Date.now(),
      hasMore: false,
      conversations: [makeChatConv("c-gap", 14, "Recovered via Pull")],
      messages: [],
      preferences: null,
    }));

    const engine = new SyncEngine(
      { syncPull, syncPush: vi.fn() },
      () => undefined,
      {
        localEpoch: "epoch-1",
        localCursor: 10,
        serverTimeOffsetMs: 0,
        conversations: {},
        messagesByConversation: {},
        orphanMessages: {},
        preferences: null,
        pendingBatches: [],
        isolatedStaleBatchesCount: 0,
        isSyncing: false,
      },
    );

    await engine.handleWsDelta({
      type: "sync:delta",
      fromCursor: 12,
      cursor: 15,
      conversations: [makeChatConv("c-dropped", 15, "Dropped WS Frame")],
      messages: [],
      preferences: null,
    });

    expect(syncPull).toHaveBeenCalledTimes(1);
    const snap = engine.getSnapshot();
    expect(snap.conversations["c-dropped"]).toBeUndefined();
    expect(snap.conversations["c-gap"]?.title).toBe("Recovered via Pull");
    expect(snap.localCursor).toBe(15);
  });

  it("never overwrites localCursor directly with SyncPushResponse.latestCursor and clears queue on 409 sync_cursor_stale", async () => {
    let observedCursorDuringPushAck = -1;

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      if (q.mode === "delta") {
        if (observedCursorDuringPushAck === -1) {
          observedCursorDuringPushAck = q.cursor;
        }
        return {
          mode: "delta",
          syncEpoch: "epoch-1",
          snapshotCursor: null,
          nextCursor: Math.max(q.cursor, 9),
          minValidCursor: 0,
          resetRequired: false,
          serverTime: Date.now(),
          hasMore: false,
          conversations: q.cursor < 9 ? [makeChatConv("c-1", 9, "Server Canonical")] : [],
          messages: [],
          preferences: null,
        };
      }
      return {
        mode: "full",
        syncEpoch: "epoch-1",
        snapshotCursor: 20,
        nextCursor: 20,
        minValidCursor: 15,
        resetRequired: false,
        serverTime: Date.now(),
        hasMore: false,
        conversations: [],
        messages: [],
        preferences: null,
      };
    });

    let shouldFail409 = false;
    const syncPush = vi.fn(async (_req: SyncPushRequest): Promise<SyncPushResponse> => {
      if (shouldFail409) {
        throw new OmniSparkHttpError(409, {
          code: "sync_cursor_stale",
          message: "Cursor stale after 30d GC",
          retryable: false,
        });
      }
      return {
        syncEpoch: "epoch-1",
        latestCursor: 9,
        serverTime: Date.now(),
        acceptedConversationIds: ["c-1"],
        acceptedMessageIds: [],
        acceptedPreferences: false,
        rejected: [],
      };
    });

    const engine = new SyncEngine(
      { syncPull, syncPush },
      () => undefined,
      {
        localEpoch: "epoch-1",
        localCursor: 5,
        serverTimeOffsetMs: 0,
        conversations: {},
        messagesByConversation: {},
        orphanMessages: {},
        preferences: null,
        pendingBatches: [],
        isolatedStaleBatchesCount: 0,
        isSyncing: false,
      },
    );

    engine.stageConversation(makeChatConv("c-1", 0, "Draft"), {
      id: "c-1",
      baseVersion: null,
      createType: "chat",
      title: "Draft",
      updatedAt: Date.now(),
    });

    await engine.flushPushQueue();
    expect(observedCursorDuringPushAck).toBe(5);
    expect(engine.getSnapshot().localCursor).toBe(9);

    shouldFail409 = true;
    engine.stageConversation(makeChatConv("c-old-gc", 5, "Old"), {
      id: "c-old-gc",
      baseVersion: 5,
      title: "Old",
      updatedAt: Date.now(),
    });
    await engine.flushPushQueue();

    const snapAfter409 = engine.getSnapshot();
    expect(snapAfter409.pendingBatches).toHaveLength(0);
    expect(snapAfter409.isolatedStaleBatchesCount).toBe(1);
    expect(snapAfter409.localCursor).toBe(20);
  });
});
