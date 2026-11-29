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

export interface SyncStateSnapshot {
  localEpoch: string | null;
  localCursor: number;
  serverTimeOffsetMs: number;
  conversations: Record<string, Conversation>;
  messagesByConversation: Record<string, Message[]>;
  orphanMessages: Record<string, Message[]>;
  preferences: UserPreferences | null;
  pendingConversations: Record<string, ConversationPatch>;
  pendingMessages: Record<string, MessagePatch>;
  pendingPreferences: UserPreferencesPatch | null;
  isolatedStaleBatchesCount: number;
  isSyncing: boolean;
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
    pendingConversations: {},
    pendingMessages: {},
    pendingPreferences: null,
    isolatedStaleBatchesCount: 0,
    isSyncing: false,
  };
}

/**
 * Pure, deterministic Sync State Machine strictly implementing CONTRACT.md §4:
 * - Epoch & cursor validation on `auth:ok`, `pull`, and `push`
 * - `mode=full` multi-page snapshot pull independent of `minValidCursor` with `syncEpoch` + `snapshotCursor` locking
 * - Immediate isolation/clearing of stale offline queue on epoch/GC reset (never resurrects tombstones)
 * - `localCursor` ONLY advances via `pull` or contiguous `sync:delta` (`fromCursor === localCursor`), NEVER from `SyncPushResponse.latestCursor`
 * - Orphan message buffering across/within pagination pages
 * - Zero-leakage `SyncRejectedItem` reconciliation (`conflict` -> authoritative `current`; `expired/not_found/forbidden/invalid` -> purge local item)
 */
export class SyncEngine {
  private state: SyncStateSnapshot;
  private readonly adapter: Pick<OmniSparkBackendAdapter, "syncPull" | "syncPush">;
  private readonly onChange: (snapshot: SyncStateSnapshot) => void;
  private activeResetPromise: Promise<void> | null = null;
  private activePullPromise: Promise<void> | null = null;

  constructor(
    adapter: Pick<OmniSparkBackendAdapter, "syncPull" | "syncPush">,
    onChange: (snapshot: SyncStateSnapshot) => void,
    initialSnapshot?: SyncStateSnapshot | null,
  ) {
    this.adapter = adapter;
    this.onChange = onChange;
    this.state = initialSnapshot
      ? structuredClone(initialSnapshot)
      : createInitialSyncSnapshot();
  }

  getSnapshot(): SyncStateSnapshot {
    return this.state;
  }

  getCalibratedServerNow(nowMs: number = Date.now()): number {
    return nowMs + this.state.serverTimeOffsetMs;
  }

  private emit(): void {
    this.onChange({ ...this.state });
  }

  private updateServerClock(serverTime: number): void {
    this.state.serverTimeOffsetMs = serverTime - Date.now();
  }

  /**
   * CONTRACT §4.3: Handle WS `auth:ok` frame immediately after connection/foreground resume.
   */
  async handleAuthOk(
    frame: Extract<WsServerFrame, { type: "auth:ok" }>,
  ): Promise<void> {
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
   * CONTRACT §4.3: Handle WS `sync:delta` frame.
   * Drops frame and triggers `pullDelta()` immediately if `fromCursor !== localCursor`.
   */
  async handleWsDelta(
    frame: Extract<WsServerFrame, { type: "sync:delta" }>,
  ): Promise<void> {
    if (!this.state.localEpoch) {
      await this.performFullReset();
      return;
    }
    if (frame.fromCursor !== this.state.localCursor) {
      await this.pullDelta();
      return;
    }
    this.applyIncomingBatch(
      frame.conversations,
      frame.messages,
      frame.preferences,
    );
    this.state.localCursor = frame.cursor;
    this.emit();
  }

  /**
   * CONTRACT §4.3: Handle WS `sync:hint` frame (> 256 KiB delta).
   */
  async handleWsHint(): Promise<void> {
    await this.pullDelta();
  }

  /**
   * CONTRACT §4.1 & §4.2: Full snapshot reset flow (`GET /api/sync/pull?mode=full&cursor=0`).
   * Clears local synced cache AND isolates/clears stale offline pending batches so tombstones are never resurrected.
   */
  async performFullReset(): Promise<void> {
    if (this.activeResetPromise) return this.activeResetPromise;

    this.activeResetPromise = (async () => {
      this.state.isSyncing = true;
      const hadStaleQueue =
        Object.keys(this.state.pendingConversations).length > 0 ||
        Object.keys(this.state.pendingMessages).length > 0 ||
        this.state.pendingPreferences !== null;

      // Step 1: Wipe local cache and isolate/drop stale offline queue
      this.state.conversations = {};
      this.state.messagesByConversation = {};
      this.state.orphanMessages = {};
      this.state.preferences = null;
      this.state.pendingConversations = {};
      this.state.pendingMessages = {};
      this.state.pendingPreferences = null;
      if (hadStaleQueue) {
        this.state.isolatedStaleBatchesCount += 1;
      }
      this.emit();

      try {
        // Step 2: Paginate `mode=full` from cursor=0 until hasMore === false
        let restartCount = 0;
        while (restartCount < 5) {
          let cursor = 0;
          let lockedEpoch: string | undefined = undefined;
          let lockedSnapshotCursor: number | undefined = undefined;
          let restartedMidScan = false;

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

            this.updateServerClock(res.serverTime);

            if (res.resetRequired) {
              // Snapshot rotated mid-pagination — clear partial buffer and restart from page 1
              this.state.conversations = {};
              this.state.messagesByConversation = {};
              this.state.orphanMessages = {};
              this.state.preferences = null;
              restartedMidScan = true;
              restartCount += 1;
              break;
            }

            lockedEpoch = res.syncEpoch;
            if (res.snapshotCursor !== null) {
              lockedSnapshotCursor = res.snapshotCursor;
            }

            this.applyIncomingBatch(
              res.conversations,
              res.messages,
              res.preferences,
            );

            cursor = res.nextCursor;
            if (!res.hasMore) {
              this.state.localEpoch = res.syncEpoch;
              this.state.localCursor = res.nextCursor;
              break;
            }
          }

          if (!restartedMidScan) {
            break;
          }
        }

        // Step 3: Catch any concurrent delta written after snapshotCursor during full scan
        await this.pullDeltaInternal();
      } finally {
        this.state.isSyncing = false;
        this.activeResetPromise = null;
        this.emit();
      }
    })();

    return this.activeResetPromise;
  }

  /**
   * Incremental pull (`mode=delta`). Automatically falls back to `performFullReset()` if `resetRequired: true`.
   */
  async pullDelta(): Promise<void> {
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
    this.activePullPromise = (async () => {
      this.state.isSyncing = true;
      this.emit();
      try {
        await this.pullDeltaInternal();
      } finally {
        this.state.isSyncing = false;
        this.activePullPromise = null;
        this.emit();
      }
    })();
    return this.activePullPromise;
  }

  private async pullDeltaInternal(): Promise<void> {
    while (this.state.localEpoch) {
      const res = await this.adapter.syncPull({
        mode: "delta",
        syncEpoch: this.state.localEpoch,
        cursor: this.state.localCursor,
        limit: 200,
      });

      this.updateServerClock(res.serverTime);

      if (res.resetRequired || res.syncEpoch !== this.state.localEpoch) {
        this.activePullPromise = null;
        await this.performFullReset();
        return;
      }

      this.applyIncomingBatch(
        res.conversations,
        res.messages,
        res.preferences,
      );
      this.state.localCursor = res.nextCursor;

      if (!res.hasMore) {
        break;
      }
    }
  }

  private applyIncomingBatch(
    conversations: Conversation[],
    messages: Message[],
    preferences: UserPreferences | null,
  ): void {
    for (const conv of conversations) {
      if (conv.deletedAt !== null || conv.purgedAt !== null) {
        delete this.state.conversations[conv.id];
        delete this.state.messagesByConversation[conv.id];
        delete this.state.orphanMessages[conv.id];
        continue;
      }
      const existing = this.state.conversations[conv.id];
      if (!existing || conv.version >= existing.version) {
        this.state.conversations[conv.id] = conv;
      }
      // Flush any previously stashed orphan messages for this conversation!
      const orphans = this.state.orphanMessages[conv.id];
      if (orphans && orphans.length > 0) {
        delete this.state.orphanMessages[conv.id];
        for (const m of orphans) {
          this.upsertSingleMessage(m);
        }
      }
    }

    for (const rawMsg of messages) {
      const normalizedMsg: Message = rawMsg.richDocJson
        ? { ...rawMsg, richDocJson: RichDocJsonSchema.parse(rawMsg.richDocJson) }
        : rawMsg;

      if (normalizedMsg.deletedAt !== null) {
        this.removeSingleMessage(normalizedMsg.conversationId, normalizedMsg.id);
        continue;
      }

      if (!this.state.conversations[normalizedMsg.conversationId]) {
        // Parent conversation hasn't arrived yet in pagination — stash in orphan buffer!
        const list = this.state.orphanMessages[normalizedMsg.conversationId] ?? [];
        const idx = list.findIndex((x) => x.id === normalizedMsg.id);
        if (idx >= 0) list[idx] = normalizedMsg;
        else list.push(normalizedMsg);
        this.state.orphanMessages[normalizedMsg.conversationId] = list;
        continue;
      }

      this.upsertSingleMessage(normalizedMsg);
    }

    if (preferences) {
      if (
        !this.state.preferences ||
        preferences.version >= this.state.preferences.version
      ) {
        this.state.preferences = preferences;
      }
    }
  }

  private upsertSingleMessage(msg: Message): void {
    const list = [...(this.state.messagesByConversation[msg.conversationId] ?? [])];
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
    this.state.messagesByConversation[msg.conversationId] = list;
  }

  private removeSingleMessage(conversationId: string, messageId: string): void {
    const list = this.state.messagesByConversation[conversationId];
    if (list) {
      this.state.messagesByConversation[conversationId] = list.filter(
        (m) => m.id !== messageId,
      );
    }
    const orphans = this.state.orphanMessages[conversationId];
    if (orphans) {
      this.state.orphanMessages[conversationId] = orphans.filter(
        (m) => m.id !== messageId,
      );
    }
  }

  /* ======================== Optimistic Local Mutations + Strict Whitelist Queue ======================== */

  stageConversation(conv: Conversation, patch: ConversationPatch): void {
    const strictPatch = ConversationPatchSchema.parse(patch);
    if (conv.deletedAt !== null) {
      delete this.state.conversations[conv.id];
      delete this.state.messagesByConversation[conv.id];
    } else {
      this.state.conversations[conv.id] = conv;
    }
    this.state.pendingConversations[conv.id] = strictPatch;
    this.emit();
  }

  stageMessage(msg: Message, patch: MessagePatch): void {
    const strictPatch = MessagePatchSchema.parse(patch);
    if (msg.deletedAt !== null) {
      this.removeSingleMessage(msg.conversationId, msg.id);
    } else {
      this.upsertSingleMessage(msg);
    }
    this.state.pendingMessages[msg.id] = strictPatch;
    this.emit();
  }

  stagePreferences(prefs: UserPreferences, patch: UserPreferencesPatch): void {
    const strictPatch = UserPreferencesPatchSchema.parse(patch);
    this.state.preferences = prefs;
    this.state.pendingPreferences = strictPatch;
    this.emit();
  }

  applyPromotedConversation(conv: Conversation): void {
    this.state.conversations[conv.id] = conv;
    delete this.state.pendingConversations[conv.id];
    this.emit();
  }

  /**
   * Flushes staged mutations via `POST /api/sync/push` strictly following CONTRACT §4.1:
   * - Requires valid `localEpoch`;
   * - Sends `syncEpoch`, `lastSyncedCursor: localCursor`, and `idempotencyKey`;
   * - NEVER overwrites `localCursor` with `res.latestCursor`!
   * - On `409 sync_epoch_mismatch` or `409 sync_cursor_stale`, immediately runs `performFullReset()`.
   */
  async flushPushQueue(): Promise<void> {
    if (!this.state.localEpoch) {
      return;
    }

    const conversations = Object.values(this.state.pendingConversations).slice(
      0,
      SYNC_PUSH_LIMITS.MAX_CONVERSATIONS,
    );
    const messages = Object.values(this.state.pendingMessages).slice(
      0,
      SYNC_PUSH_LIMITS.MAX_MESSAGES,
    );
    const preferences = this.state.pendingPreferences;

    if (
      conversations.length === 0 &&
      messages.length === 0 &&
      preferences === null
    ) {
      return;
    }

    const req: SyncPushRequest = {
      syncEpoch: this.state.localEpoch,
      lastSyncedCursor: this.state.localCursor,
      idempotencyKey: `push-${crypto.randomUUID()}`,
      conversations,
      messages,
      preferences,
    };

    try {
      const res = await this.adapter.syncPush(req);
      this.updateServerClock(res.serverTime);

      // Clear accepted items from pending queue (WITHOUT touching localCursor!)
      for (const cid of res.acceptedConversationIds) {
        delete this.state.pendingConversations[cid];
      }
      for (const mid of res.acceptedMessageIds) {
        delete this.state.pendingMessages[mid];
      }
      if (res.acceptedPreferences) {
        this.state.pendingPreferences = null;
      }

      // Reconcile rejected items
      for (const item of res.rejected) {
        this.reconcileRejectedItem(item);
      }

      this.emit();
      // Pull authoritative delta to advance localCursor cleanly if server cursor moved ahead
      if (res.latestCursor > this.state.localCursor) {
        await this.pullDelta();
      }
    } catch (err) {
      if (
        err instanceof OmniSparkHttpError &&
        err.status === 409 &&
        (err.code === "sync_epoch_mismatch" || err.code === "sync_cursor_stale")
      ) {
        await this.performFullReset();
        return;
      }
      throw err;
    }
  }

  private reconcileRejectedItem(item: SyncRejectedItem): void {
    if (item.entity === "conversation") {
      delete this.state.pendingConversations[item.id];
      if (item.reason === "conflict") {
        if (item.current.deletedAt !== null || item.current.purgedAt !== null) {
          delete this.state.conversations[item.id];
          delete this.state.messagesByConversation[item.id];
        } else {
          this.state.conversations[item.id] = item.current;
        }
      } else {
        // forbidden | not_found | invalid | expired -> current is strictly null, purge local copy!
        delete this.state.conversations[item.id];
        delete this.state.messagesByConversation[item.id];
      }
      return;
    }

    if (item.entity === "message") {
      const staged = this.state.pendingMessages[item.id];
      delete this.state.pendingMessages[item.id];
      if (item.reason === "conflict") {
        if (item.current.deletedAt !== null) {
          this.removeSingleMessage(item.current.conversationId, item.id);
        } else {
          this.upsertSingleMessage(item.current);
        }
      } else if (staged) {
        this.removeSingleMessage(staged.conversationId, item.id);
      }
      return;
    }

    if (item.entity === "preferences") {
      this.state.pendingPreferences = null;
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
