import {
  ConversationPatchSchema,
  MessagePatchSchema,
  RichDocJsonSchema,
  SYNC_PUSH_LIMITS,
  UserPreferencesPatchSchema,
  type Conversation,
  type ConversationPatch,
  type Message,
  type MessagePatch,
  type SyncPushRequest,
  type SyncRejectedItem,
  type UserPreferences,
  type UserPreferencesPatch,
  type WsServerFrame,
} from "@omnispark/shared";
import { OmniSparkHttpError, type OmniSparkBackendAdapter } from "./types.js";

/**
 * Frozen push batch preserving its original `(syncEpoch, lastSyncedCursor, idempotencyKey, payload)`
 * across cursor advances and network retries (GPT Blocker #2).
 */
export interface PendingPushBatch {
  idempotencyKey: string;
  syncEpoch: string;
  lastSyncedCursor: number;
  conversations: Record<string, ConversationPatch>;
  messages: Record<string, MessagePatch>;
  preferences: UserPreferencesPatch | null;
  frozen: boolean;
}

export interface SyncStateSnapshot {
  localEpoch: string | null;
  localCursor: number;
  serverTimeOffsetMs: number;
  conversations: Record<string, Conversation>;
  messagesByConversation: Record<string, Message[]>;
  orphanMessages: Record<string, Message[]>;
  preferences: UserPreferences | null;
  /** Ordered queue of pending push batches pinned to their creation epoch & cursor */
  pendingBatches: PendingPushBatch[];
  isolatedStaleBatchesCount: number;
  isSyncing: boolean;
}

interface SyncDataBuffer {
  conversations: Record<string, Conversation>;
  messagesByConversation: Record<string, Message[]>;
  orphanMessages: Record<string, Message[]>;
  preferences: UserPreferences | null;
}

function createEmptyBuffer(): SyncDataBuffer {
  return {
    conversations: {},
    messagesByConversation: {},
    orphanMessages: {},
    preferences: null,
  };
}

export function createInitialSyncSnapshot(): SyncStateSnapshot {
  return {
    localEpoch: null,
    localCursor: 0,
    serverTimeOffsetMs: 0,
    conversations: {},
    messagesByConversation: {},
    orphanMessages: {},
    preferences: null,
    pendingBatches: [],
    isolatedStaleBatchesCount: 0,
    isSyncing: false,
  };
}

/**
 * Normalizes any hydrated snapshot safely (handles older cached shapes cleanly).
 */
function hydrateSnapshot(raw: SyncStateSnapshot): SyncStateSnapshot {
  const cloned = structuredClone(raw);
  return {
    ...createInitialSyncSnapshot(),
    ...cloned,
    pendingBatches: Array.isArray(cloned.pendingBatches)
      ? cloned.pendingBatches
      : [],
  };
}

/**
 * Deterministic Sync State Machine strictly implementing CONTRACT.md §4 & GPT Blocker #1/#2:
 * - Single non-reentrant reset loop (`performFullReset`) staging full scan + post-snapshot catch-up delta
 *   into a temporary buffer before atomic publication — zero self-await deadlock, zero mid-scan WS/HTTP pollution.
 * - Monotonic `operationSeq` + `dispose()` invalidating stale in-flight HTTP/WS callbacks on reset, logout, or account switch.
 * - Frozen `PendingPushBatch` queue locking original `(syncEpoch, lastSyncedCursor, idempotencyKey, payload)`
 *   so cursor advances NEVER relabel older edits and dropped-response retries replay the exact same batch.
 */
export class SyncEngine {
  private state: SyncStateSnapshot;
  private readonly adapter: Pick<OmniSparkBackendAdapter, "syncPull" | "syncPush">;
  private readonly onChange: (snapshot: SyncStateSnapshot) => void;
  private activeResetPromise: Promise<void> | null = null;
  private activePullPromise: Promise<void> | null = null;
  private activePushPromise: Promise<void> | null = null;
  private resetInProgress = false;
  private pendingWsWatermarkDuringReset: number | null = null;
  private pendingWsHintDuringReset = false;
  private disposed = false;
  private operationSeq = 0;

  constructor(
    adapter: Pick<OmniSparkBackendAdapter, "syncPull" | "syncPush">,
    onChange: (snapshot: SyncStateSnapshot) => void,
    initialSnapshot?: SyncStateSnapshot | null,
  ) {
    this.adapter = adapter;
    this.onChange = onChange;
    this.state = initialSnapshot
      ? hydrateSnapshot(initialSnapshot)
      : createInitialSyncSnapshot();
  }

  /**
   * Permanently invalidates this SyncEngine instance (called on logout, revocation, or account switch).
   * Any in-flight HTTP responses or queued callbacks are silently discarded and will NEVER call `onChange`.
   */
  dispose(): void {
    this.disposed = true;
    this.operationSeq += 1;
    this.resetInProgress = false;
    this.pendingWsWatermarkDuringReset = null;
    this.pendingWsHintDuringReset = false;
    this.activeResetPromise = null;
    this.activePullPromise = null;
    this.activePushPromise = null;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getSnapshot(): SyncStateSnapshot {
    return this.state;
  }

  getCalibratedServerNow(nowMs: number = Date.now()): number {
    return nowMs + this.state.serverTimeOffsetMs;
  }

  private emit(): void {
    if (this.disposed) return;
    this.onChange({
      ...this.state,
      pendingBatches: this.state.pendingBatches.map((b) => ({ ...b })),
    });
  }

  private updateServerClock(serverTime: number): void {
    if (this.disposed) return;
    this.state.serverTimeOffsetMs = serverTime - Date.now();
  }

  /**
   * CONTRACT §4.3: Handle WS `auth:ok` frame immediately after connection/foreground resume.
   */
  async handleAuthOk(
    frame: Extract<WsServerFrame, { type: "auth:ok" }>,
  ): Promise<void> {
    if (this.disposed) return;
    this.updateServerClock(frame.serverTime);
    const { localEpoch, localCursor } = this.state;

    const needsReset =
      localEpoch === null ||
      localEpoch !== frame.syncEpoch ||
      localCursor < frame.minValidCursor ||
      localCursor > frame.latestCursor;

    if (needsReset) {
      await this.performFullReset();
      return;
    }

    if (localCursor < frame.latestCursor) {
      await this.pullDelta();
    } else {
      this.emit();
    }
  }

  /**
   * CONTRACT §4.3 + GPT rev 6 Blocker #2: Handle WS `sync:delta` frame.
   * While a full reset is staging, NEVER mutates live state/cursor, but records the latest WS
   * watermark and sets a pending catch-up flag so any write arriving while the final `hasMore=false`
   * HTTP response is in flight is guaranteed to be caught up before atomic publication!
   */
  async handleWsDelta(
    frame: Extract<WsServerFrame, { type: "sync:delta" }>,
  ): Promise<void> {
    if (this.disposed) return;
    if (this.resetInProgress) {
      this.pendingWsWatermarkDuringReset = Math.max(
        this.pendingWsWatermarkDuringReset ?? 0,
        frame.cursor,
      );
      this.pendingWsHintDuringReset = true;
      return;
    }
    if (!this.state.localEpoch) {
      await this.performFullReset();
      return;
    }
    if (frame.fromCursor !== this.state.localCursor) {
      await this.pullDelta();
      return;
    }
    this.applyIncomingBatchToBuffer(
      this.state,
      frame.conversations,
      frame.messages,
      frame.preferences,
    );
    this.state.localCursor = frame.cursor;
    // Freeze any open pending batch created at the older cursor so it retains its original lastSyncedCursor!
    this.freezeOpenPendingBatches();
    this.emit();
  }

  /**
   * CONTRACT §4.3 + GPT rev 6 Blocker #2: Handle WS `sync:hint` frame (> 256 KiB delta).
   * If a full reset is staging, marks pending catch-up so handoff pulls the hinted delta before/at publish.
   */
  async handleWsHint(): Promise<void> {
    if (this.disposed) return;
    if (this.resetInProgress) {
      this.pendingWsHintDuringReset = true;
      return;
    }
    await this.pullDelta();
  }

  /**
   * CONTRACT §4.1 & §4.2 + GPT Blocker #2 & rev 6:
   * Single non-reentrant reset flow:
   * 1. Immediately wipes live state, isolates/clears stale offline pending batches, and invalidates older HTTP responses.
   * 2. Stages all `mode=full` pages AND post-snapshot `mode=delta` catch-up into a fresh temporary buffer.
   * 3. If catch-up delta returns `resetRequired: true` or a new `syncEpoch`, loops cleanly in-place (ZERO deadlock!).
   * 4. If a WS `sync:delta` or `sync:hint` arrived while the final `hasMore=false` HTTP response was in flight,
   *    re-runs catch-up delta from `catchUpCursor` BEFORE atomic publication so live writes are never silently missed!
   * 5. Atomically publishes the completed snapshot + epoch + cursor once caught up.
   */
  async performFullReset(): Promise<void> {
    if (this.disposed) return;
    if (this.activeResetPromise) return this.activeResetPromise;

    const myOpSeq = ++this.operationSeq;
    this.resetInProgress = true;
    this.pendingWsWatermarkDuringReset = null;
    this.pendingWsHintDuringReset = false;
    this.activePullPromise = null;
    let needsPostPublishPull = false;

    this.activeResetPromise = (async () => {
      this.state.isSyncing = true;
      const hadStaleQueue = this.state.pendingBatches.length > 0;

      // Step 1: Wipe live state and isolate/drop all stale offline push batches immediately
      this.state.conversations = {};
      this.state.messagesByConversation = {};
      this.state.orphanMessages = {};
      this.state.preferences = null;
      this.state.pendingBatches = [];
      this.state.localEpoch = null;
      this.state.localCursor = 0;
      if (hadStaleQueue) {
        this.state.isolatedStaleBatchesCount += 1;
      }
      this.emit();

      try {
        let attempt = 0;
        while (attempt < 6) {
          if (this.disposed || myOpSeq !== this.operationSeq) return;
          attempt += 1;

          const staging = createEmptyBuffer();
          let cursor = 0;
          let lockedEpoch: string | undefined = undefined;
          let lockedSnapshotCursor: number | undefined = undefined;
          let restartRequired = false;

          // Step 2: Paginate `mode=full` into temporary staging buffer
          while (true) {
            const res = await this.adapter.syncPull({
              mode: "full",
              cursor,
              ...(lockedEpoch ? { syncEpoch: lockedEpoch } : {}),
              ...(lockedSnapshotCursor !== undefined
                ? { snapshotCursor: lockedSnapshotCursor }
                : {}),
              limit: 200,
            });
            if (this.disposed || myOpSeq !== this.operationSeq) return;

            this.updateServerClock(res.serverTime);

            if (
              res.resetRequired ||
              (lockedEpoch !== undefined && res.syncEpoch !== lockedEpoch)
            ) {
              restartRequired = true;
              break;
            }

            lockedEpoch = res.syncEpoch;
            if (res.snapshotCursor !== null) {
              lockedSnapshotCursor = res.snapshotCursor;
            }

            this.applyIncomingBatchToBuffer(
              staging,
              res.conversations,
              res.messages,
              res.preferences,
            );

            cursor = res.nextCursor;
            if (!res.hasMore) {
              break;
            }
          }

          if (restartRequired || !lockedEpoch) {
            // Clear stale-epoch WS watermark before restarting on a newer epoch
            this.pendingWsWatermarkDuringReset = null;
            this.pendingWsHintDuringReset = false;
            continue;
          }

          // Step 3: Catch-up `mode=delta` from snapshotCursor inside the SAME staging buffer.
          // Tracks any WS `sync:delta` / `sync:hint` arriving while HTTP responses are in flight
          // and catches up BEFORE atomic publish so concurrent writes are never lost on subsequent silence!
          let catchUpCursor = lockedSnapshotCursor ?? cursor;
          let extraWsCatchUpRounds = 0;
          const MAX_EXTRA_WS_CATCHUP_ROUNDS = 12;

          while (true) {
            const prevCursor = catchUpCursor;
            // Clear hint immediately BEFORE issuing delta pull; any WS frame arriving while this
            // request is in flight will re-arm `pendingWsHintDuringReset = true`!
            this.pendingWsHintDuringReset = false;

            const deltaRes = await this.adapter.syncPull({
              mode: "delta",
              syncEpoch: lockedEpoch,
              cursor: catchUpCursor,
              limit: 200,
            });
            if (this.disposed || myOpSeq !== this.operationSeq) return;

            this.updateServerClock(deltaRes.serverTime);

            if (deltaRes.resetRequired || deltaRes.syncEpoch !== lockedEpoch) {
              restartRequired = true;
              break;
            }

            this.applyIncomingBatchToBuffer(
              staging,
              deltaRes.conversations,
              deltaRes.messages,
              deltaRes.preferences,
            );
            catchUpCursor = Math.max(catchUpCursor, deltaRes.nextCursor);

            if (deltaRes.hasMore) {
              continue;
            }

            // Re-pull if a WS frame/hint arrived while this final `hasMore=false` request was in flight,
            // or if a recorded WS watermark is strictly ahead of `catchUpCursor` and server just advanced.
            const wsArrivedInFlight = this.pendingWsHintDuringReset;
            const watermarkStillAhead =
              this.pendingWsWatermarkDuringReset !== null &&
              this.pendingWsWatermarkDuringReset > catchUpCursor &&
              catchUpCursor > prevCursor;

            if (wsArrivedInFlight || watermarkStillAhead) {
              if (extraWsCatchUpRounds < MAX_EXTRA_WS_CATCHUP_ROUNDS) {
                extraWsCatchUpRounds += 1;
                continue;
              }
              needsPostPublishPull = true;
            }
            break;
          }

          if (restartRequired) {
            this.pendingWsWatermarkDuringReset = null;
            this.pendingWsHintDuringReset = false;
            continue;
          }

          // Step 4: Atomically publish staging snapshot + committed epoch & cursor (zero await before handoff!)
          if (this.disposed || myOpSeq !== this.operationSeq) return;
          this.state.conversations = staging.conversations;
          this.state.messagesByConversation = staging.messagesByConversation;
          this.state.orphanMessages = staging.orphanMessages;
          this.state.preferences = staging.preferences;
          this.state.localEpoch = lockedEpoch;
          this.state.localCursor = catchUpCursor;
          break;
        }
      } finally {
        this.pendingWsWatermarkDuringReset = null;
        this.pendingWsHintDuringReset = false;
        if (!this.disposed && myOpSeq === this.operationSeq) {
          this.state.isSyncing = false;
          this.resetInProgress = false;
          this.activeResetPromise = null;
          this.emit();
        } else {
          this.resetInProgress = false;
          this.activeResetPromise = null;
        }
      }

      if (needsPostPublishPull && !this.disposed && myOpSeq === this.operationSeq) {
        await this.pullDelta();
      }
    })();

    return this.activeResetPromise;
  }

  /**
   * Incremental pull (`mode=delta`). Invalidates stale responses if a reset starts concurrently.
   */
  async pullDelta(): Promise<void> {
    if (this.disposed) return;
    if (this.activeResetPromise) {
      await this.activeResetPromise;
      return;
    }
    if (!this.state.localEpoch) {
      await this.performFullReset();
      return;
    }
    if (this.activePullPromise) {
      return this.activePullPromise;
    }

    const myOpSeq = this.operationSeq;
    let shouldTriggerReset = false;

    this.activePullPromise = (async () => {
      this.state.isSyncing = true;
      this.emit();
      try {
        while (!this.disposed && myOpSeq === this.operationSeq && this.state.localEpoch) {
          const expectedEpoch = this.state.localEpoch;
          const res = await this.adapter.syncPull({
            mode: "delta",
            syncEpoch: expectedEpoch,
            cursor: this.state.localCursor,
            limit: 200,
          });
          if (this.disposed || myOpSeq !== this.operationSeq) return;

          this.updateServerClock(res.serverTime);

          if (res.resetRequired || res.syncEpoch !== expectedEpoch) {
            shouldTriggerReset = true;
            return;
          }

          this.applyIncomingBatchToBuffer(
            this.state,
            res.conversations,
            res.messages,
            res.preferences,
          );
          if (res.nextCursor > this.state.localCursor) {
            this.state.localCursor = res.nextCursor;
            // Freeze any older open pending batch so it keeps its original lastSyncedCursor!
            this.freezeOpenPendingBatches();
          }

          if (!res.hasMore) {
            break;
          }
        }
      } finally {
        if (!this.disposed && myOpSeq === this.operationSeq) {
          this.state.isSyncing = false;
          this.activePullPromise = null;
          this.emit();
        } else {
          this.activePullPromise = null;
        }
      }
    })();

    await this.activePullPromise;
    if (shouldTriggerReset && !this.disposed && myOpSeq === this.operationSeq) {
      await this.performFullReset();
    }
  }

  private applyIncomingBatchToBuffer(
    target: SyncDataBuffer,
    conversations: Conversation[],
    messages: Message[],
    preferences: UserPreferences | null,
  ): void {
    for (const conv of conversations) {
      if (conv.deletedAt !== null || conv.purgedAt !== null) {
        delete target.conversations[conv.id];
        delete target.messagesByConversation[conv.id];
        delete target.orphanMessages[conv.id];
        continue;
      }
      const existing = target.conversations[conv.id];
      if (!existing || conv.version >= existing.version) {
        target.conversations[conv.id] = conv;
      }
      const orphans = target.orphanMessages[conv.id];
      if (orphans && orphans.length > 0) {
        delete target.orphanMessages[conv.id];
        for (const m of orphans) {
          this.upsertSingleMessageInBuffer(target, m);
        }
      }
    }

    for (const rawMsg of messages) {
      const normalizedMsg: Message = rawMsg.richDocJson
        ? { ...rawMsg, richDocJson: RichDocJsonSchema.parse(rawMsg.richDocJson) }
        : rawMsg;

      if (normalizedMsg.deletedAt !== null) {
        this.removeSingleMessageInBuffer(
          target,
          normalizedMsg.conversationId,
          normalizedMsg.id,
        );
        continue;
      }

      if (!target.conversations[normalizedMsg.conversationId]) {
        const list = target.orphanMessages[normalizedMsg.conversationId] ?? [];
        const idx = list.findIndex((x) => x.id === normalizedMsg.id);
        if (idx >= 0) list[idx] = normalizedMsg;
        else list.push(normalizedMsg);
        target.orphanMessages[normalizedMsg.conversationId] = list;
        continue;
      }

      this.upsertSingleMessageInBuffer(target, normalizedMsg);
    }

    if (preferences) {
      if (
        !target.preferences ||
        preferences.version >= target.preferences.version
      ) {
        target.preferences = preferences;
      }
    }
  }

  private upsertSingleMessageInBuffer(
    target: SyncDataBuffer,
    msg: Message,
  ): void {
    const list = [...(target.messagesByConversation[msg.conversationId] ?? [])];
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      const prev = list[idx]!;
      if (msg.version >= prev.version || msg.updatedAt >= prev.updatedAt) {
        list[idx] = msg;
      }
    } else {
      list.push(msg);
    }
    list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    target.messagesByConversation[msg.conversationId] = list;
  }

  private removeSingleMessageInBuffer(
    target: SyncDataBuffer,
    conversationId: string,
    messageId: string,
  ): void {
    const list = target.messagesByConversation[conversationId];
    if (list) {
      target.messagesByConversation[conversationId] = list.filter(
        (m) => m.id !== messageId,
      );
    }
    const orphans = target.orphanMessages[conversationId];
    if (orphans) {
      target.orphanMessages[conversationId] = orphans.filter(
        (m) => m.id !== messageId,
      );
    }
  }

  /* ======================== Frozen Pending Batch Staging & Flushing ======================== */

  private freezeOpenPendingBatches(): void {
    for (const batch of this.state.pendingBatches) {
      batch.frozen = true;
    }
  }

  private getOrOpenWritableBatch(): PendingPushBatch | null {
    const epoch = this.state.localEpoch;
    if (!epoch) return null;
    const cursor = this.state.localCursor;

    const tail = this.state.pendingBatches[this.state.pendingBatches.length - 1];
    if (
      tail &&
      !tail.frozen &&
      tail.syncEpoch === epoch &&
      tail.lastSyncedCursor === cursor &&
      Object.keys(tail.conversations).length < SYNC_PUSH_LIMITS.MAX_CONVERSATIONS &&
      Object.keys(tail.messages).length < SYNC_PUSH_LIMITS.MAX_MESSAGES
    ) {
      return tail;
    }

    const fresh: PendingPushBatch = {
      idempotencyKey: `push-${crypto.randomUUID()}`,
      syncEpoch: epoch,
      lastSyncedCursor: cursor,
      conversations: {},
      messages: {},
      preferences: null,
      frozen: false,
    };
    this.state.pendingBatches.push(fresh);
    return fresh;
  }

  stageConversation(conv: Conversation, patch: ConversationPatch): void {
    if (this.disposed) return;
    const strictPatch = ConversationPatchSchema.parse(patch);
    if (conv.deletedAt !== null) {
      delete this.state.conversations[conv.id];
      delete this.state.messagesByConversation[conv.id];
    } else {
      this.state.conversations[conv.id] = conv;
    }
    const batch = this.getOrOpenWritableBatch();
    if (batch) {
      batch.conversations[conv.id] = strictPatch;
    }
    this.emit();
  }

  stageMessage(msg: Message, patch: MessagePatch): void {
    if (this.disposed) return;
    const strictPatch = MessagePatchSchema.parse(patch);
    if (msg.deletedAt !== null) {
      this.removeSingleMessageInBuffer(this.state, msg.conversationId, msg.id);
    } else {
      this.upsertSingleMessageInBuffer(this.state, msg);
    }
    const batch = this.getOrOpenWritableBatch();
    if (batch) {
      batch.messages[msg.id] = strictPatch;
    }
    this.emit();
  }

  stagePreferences(prefs: UserPreferences, patch: UserPreferencesPatch): void {
    if (this.disposed) return;
    const strictPatch = UserPreferencesPatchSchema.parse(patch);
    this.state.preferences = prefs;
    const batch = this.getOrOpenWritableBatch();
    if (batch) {
      batch.preferences = strictPatch;
    }
    this.emit();
  }

  applyPromotedConversation(conv: Conversation): void {
    if (this.disposed) return;
    this.state.conversations[conv.id] = conv;
    // Remove un-frozen pending conversation patches for this now-promoted conversation
    for (const batch of this.state.pendingBatches) {
      if (!batch.frozen) {
        delete batch.conversations[conv.id];
      }
    }
    this.pruneEmptyPendingBatches();
    this.emit();
  }

  private pruneEmptyPendingBatches(): void {
    this.state.pendingBatches = this.state.pendingBatches.filter(
      (b) =>
        Object.keys(b.conversations).length > 0 ||
        Object.keys(b.messages).length > 0 ||
        b.preferences !== null,
    );
  }

  /**
   * Flushes frozen pending batches sequentially via `POST /api/sync/push` strictly following CONTRACT §4.1:
   * - Freezes head batch before sending, locking its original `(syncEpoch, lastSyncedCursor, idempotencyKey, payload)`;
   * - If a network error / dropped response occurs, the exact same frozen batch stays at index 0 for idempotent retry;
   * - NEVER overwrites `localCursor` with `res.latestCursor`;
   * - On `409 sync_epoch_mismatch` or `409 sync_cursor_stale`, immediately runs `performFullReset()`.
   */
  async flushPushQueue(): Promise<void> {
    if (this.disposed || this.resetInProgress) return;
    if (this.activePushPromise) {
      return this.activePushPromise;
    }

    const myOpSeq = this.operationSeq;
    let triggerResetAfter = false;

    this.activePushPromise = (async () => {
      while (
        !this.disposed &&
        !this.resetInProgress &&
        myOpSeq === this.operationSeq &&
        this.state.pendingBatches.length > 0
      ) {
        this.pruneEmptyPendingBatches();
        const head = this.state.pendingBatches[0];
        if (!head) break;

        // Freeze batch so concurrent edits create a new batch and retries reuse exact key/cursor/payload!
        head.frozen = true;

        const req: SyncPushRequest = {
          syncEpoch: head.syncEpoch,
          lastSyncedCursor: head.lastSyncedCursor,
          idempotencyKey: head.idempotencyKey,
          conversations: Object.values(head.conversations),
          messages: Object.values(head.messages),
          preferences: head.preferences,
        };

        try {
          const res = await this.adapter.syncPush(req);
          if (this.disposed || myOpSeq !== this.operationSeq) return;

          this.updateServerClock(res.serverTime);

          // Remove ONLY the completed frozen head batch
          if (this.state.pendingBatches[0] === head) {
            this.state.pendingBatches.shift();
          }

          for (const item of res.rejected) {
            this.reconcileRejectedItem(item, head);
          }

          this.emit();

          if (res.latestCursor > this.state.localCursor) {
            await this.pullDelta();
          }
        } catch (err) {
          if (this.disposed || myOpSeq !== this.operationSeq) return;
          if (
            err instanceof OmniSparkHttpError &&
            err.status === 409 &&
            (err.code === "sync_epoch_mismatch" ||
              err.code === "sync_cursor_stale")
          ) {
            triggerResetAfter = true;
            return;
          }
          // Transient error / dropped response: keep `head` frozen at index 0 with exact idempotencyKey for retry!
          throw err;
        }
      }
    })();

    try {
      await this.activePushPromise;
    } finally {
      this.activePushPromise = null;
    }

    if (triggerResetAfter && !this.disposed && myOpSeq === this.operationSeq) {
      await this.performFullReset();
    }
  }

  private reconcileRejectedItem(
    item: SyncRejectedItem,
    batch: PendingPushBatch,
  ): void {
    if (item.entity === "conversation") {
      if (item.reason === "conflict") {
        if (item.current.deletedAt !== null || item.current.purgedAt !== null) {
          delete this.state.conversations[item.id];
          delete this.state.messagesByConversation[item.id];
        } else {
          this.state.conversations[item.id] = item.current;
        }
      } else {
        delete this.state.conversations[item.id];
        delete this.state.messagesByConversation[item.id];
      }
      return;
    }

    if (item.entity === "message") {
      const staged = batch.messages[item.id];
      if (item.reason === "conflict") {
        if (item.current.deletedAt !== null) {
          this.removeSingleMessageInBuffer(
            this.state,
            item.current.conversationId,
            item.id,
          );
        } else {
          this.upsertSingleMessageInBuffer(this.state, item.current);
        }
      } else if (staged) {
        this.removeSingleMessageInBuffer(
          this.state,
          staged.conversationId,
          item.id,
        );
      }
      return;
    }

    if (item.entity === "preferences") {
      if (item.reason === "conflict") {
        this.state.preferences = item.current;
      }
    }
  }
}

/**
 * Selector helpers enforcing strict isolation between `chat` and 7-day `selection` histories,
 * plus instant hiding of `expiresAt <= serverNow` selections (Handoff §4.2).
 */
export function selectActiveChatConversations(
  conversationsMap: Record<string, Conversation>,
): Conversation[] {
  return Object.values(conversationsMap)
    .filter((c) => c.type === "chat" && c.deletedAt === null && c.purgedAt === null)
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
}

export function selectActiveSelectionConversations(
  conversationsMap: Record<string, Conversation>,
  serverNowMs: number,
): Conversation[] {
  return Object.values(conversationsMap)
    .filter(
      (c) =>
        c.type === "selection" &&
        c.deletedAt === null &&
        c.purgedAt === null &&
        (c.expiresAt === null || c.expiresAt > serverNowMs),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function formatRemainingSelectionTtl(
  expiresAt: number | null,
  serverNowMs: number,
): string {
  if (expiresAt === null) return "永久";
  const diff = expiresAt - serverNowMs;
  if (diff <= 0) return "已到期";
  const totalMinutes = Math.floor(diff / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${minutes}分`;
  return `${Math.max(1, minutes)}分钟`;
}
