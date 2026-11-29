import type {
  Conversation,
  Message,
  SyncPullQuery,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
} from "@omnispark/shared";
import { describe, expect, it, vi } from "vitest";
import { OmniSparkHttpError, SyncEngine } from "../services/index.js";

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

describe("SyncEngine CONTRACT §4 state machine", () => {
  it("triggers mode=full multi-page reset on auth:ok snapshot rollback (localEpoch mismatch or localCursor > latestCursor) and isolates stale offline queue", async () => {
    const pullCalls: SyncPullQuery[] = [];

    const syncPull = vi.fn(async (q: SyncPullQuery): Promise<SyncPullResponse> => {
      pullCalls.push(q);
      if (q.mode === "full" && q.cursor === 0) {
        // Page 1: emits an orphan message BEFORE its parent conversation arrives on Page 2!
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
      // Follow-up delta pull after full scan completes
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
        pendingConversations: {
          "c-zombie": {
            id: "c-zombie",
            baseVersion: 88,
            title: "Should Not Resurrect",
            updatedAt: 1_700_000_090_000,
          },
        },
        pendingMessages: {},
        pendingPreferences: null,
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
    expect(Object.keys(snap.pendingConversations)).toHaveLength(0);
    expect(snap.isolatedStaleBatchesCount).toBe(1);
    expect(syncPush).not.toHaveBeenCalled();

    // Orphan message from Page 1 is now attached to Parent Conversation from Page 2!
    expect(snap.conversations["c-parent-1"]?.title).toBe("Restored Parent");
    expect(snap.messagesByConversation["c-parent-1"]?.[0]?.id).toBe("m-orphan-1");
    expect(pullCalls.map((c) => `${c.mode}:${c.cursor}`)).toEqual([
      "full:0",
      "full:12",
      "delta:25",
    ]);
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
        pendingConversations: {},
        pendingMessages: {},
        pendingPreferences: null,
        isolatedStaleBatchesCount: 0,
        isSyncing: false,
      },
    );

    // Frame starts at fromCursor=12 while localCursor=10 -> gap detected!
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
        // At the moment delta pull is invoked right after push, localCursor MUST still be 5 (NOT jumped to 9)!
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
        pendingConversations: {},
        pendingMessages: {},
        pendingPreferences: null,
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

    // Now test 409 sync_cursor_stale -> clears stale queue & runs mode=full reset!
    shouldFail409 = true;
    engine.stageConversation(makeChatConv("c-old-gc", 5, "Old"), {
      id: "c-old-gc",
      baseVersion: 5,
      title: "Old",
      updatedAt: Date.now(),
    });
    await engine.flushPushQueue();

    const snapAfter409 = engine.getSnapshot();
    expect(Object.keys(snapAfter409.pendingConversations)).toHaveLength(0);
    expect(snapAfter409.isolatedStaleBatchesCount).toBe(1);
    expect(snapAfter409.localCursor).toBe(20);
  });
});
