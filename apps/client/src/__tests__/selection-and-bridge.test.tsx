import {
  TAURI_COMMANDS,
  TAURI_EVENTS,
  type Conversation,
  type NativeIntent,
  type PromoteSelectionResponse,
} from "@omnispark/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MockBackendAdapter,
  OmniSparkHttpError,
  nativeBridge,
  parseNormalizedSseStream,
  selectActiveChatConversations,
  selectActiveSelectionConversations,
  type TauriRuntimeAdapter,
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

describe("7-day selection expiry, atomic promotion guards, SSE & real Tauri v2 event bridge (GPT Blocker #5)", () => {
  afterEach(() => {
    nativeBridge.setTauriRuntimeForTests(null);
    nativeBridge.resetConsumedIntentDeduplication();
    nativeBridge.clearInvocationLog();
    vi.restoreAllMocks();
  });

  it("immediately hides selection items where expiresAt <= serverNow while keeping active selections", () => {
    const serverNow = 1_750_000_000_000;
    const base: Omit<Conversation, "id" | "type" | "expiresAt"> = {
      title: "Sample",
      providerId: "p1",
      modelId: "m1",
      pinned: false,
      promotedAt: null,
      sourcePlatform: "macos",
      sourceApp: "Safari",
      selectionPresetId: "translate",
      version: 1,
      createdAt: serverNow - 10_000,
      updatedAt: serverNow - 10_000,
      deletedAt: null,
      purgedAt: null,
    };

    const map: Record<string, Conversation> = {
      "sel-expired-exact": {
        ...base,
        id: "sel-expired-exact",
        type: "selection",
        expiresAt: serverNow,
      },
      "sel-expired-past": {
        ...base,
        id: "sel-expired-past",
        type: "selection",
        expiresAt: serverNow - 1,
      },
      "sel-valid": {
        ...base,
        id: "sel-valid",
        type: "selection",
        expiresAt: serverNow + 60_000,
      },
      "chat-1": {
        ...base,
        id: "chat-1",
        type: "chat",
        expiresAt: null,
      },
    };

    const visibleSelections = selectActiveSelectionConversations(map, serverNow);
    expect(visibleSelections.map((s) => s.id)).toEqual(["sel-valid"]);

    const visibleChats = selectActiveChatConversations(map);
    expect(visibleChats.map((c) => c.id)).toEqual(["chat-1"]);
  });

  it("enforces strict promotion sequence: POST /api/selections/:id/promote MUST succeed BEFORE invoke promote_selection_to_main_window", async () => {
    window.localStorage.clear();
    const callOrder: string[] = [];

    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    const origPromote = mock.promoteSelection.bind(mock);
    vi.spyOn(mock, "promoteSelection").mockImplementation(async (id: string) => {
      callOrder.push(`rest:promote:${id}`);
      return origPromote(id);
    });

    const origBridgePromote = nativeBridge.promoteSelectionToMainWindow.bind(nativeBridge);
    const bridgeSpy = vi
      .spyOn(nativeBridge, "promoteSelectionToMainWindow")
      .mockImplementation(async (payload) => {
        callOrder.push(
          `tauri:${TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW}:${payload.conversationId}`,
        );
        return origBridgePromote(payload);
      });

    await useAppStore.getState().boot(mock);

    const promoted = await useAppStore
      .getState()
      .promoteSelectionConversation("sel-safari-01", {
        fromFloatingSelectionWindow: true,
      });

    expect(promoted).not.toBeNull();
    expect(promoted!.type).toBe("chat");
    expect(promoted!.expiresAt).toBeNull();
    expect(callOrder).toEqual([
      "rest:promote:sel-safari-01",
      `tauri:${TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW}:sel-safari-01`,
    ]);

    const state = useAppStore.getState();
    expect(state.sidebarTab).toBe("chat");
    expect(state.activeConversationId).toBe("sel-safari-01");
    expect(
      selectActiveChatConversations(state.sync.conversations).some(
        (c) => c.id === "sel-safari-01",
      ),
    ).toBe(true);

    bridgeSpy.mockRestore();
  });

  it("NEVER invokes promote_selection_to_main_window when REST promote fails (410 selection_expired) or returns unconfirmed state", async () => {
    window.localStorage.clear();
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    await useAppStore.getState().boot(mock);

    const bridgeSpy = vi.spyOn(nativeBridge, "promoteSelectionToMainWindow");

    // Case 1: REST returns 410 selection_expired
    vi.spyOn(mock, "promoteSelection").mockRejectedValueOnce(
      new OmniSparkHttpError(410, {
        code: "selection_expired",
        message: "Selection expired",
        retryable: false,
      }),
    );

    const failedRes = await useAppStore
      .getState()
      .promoteSelectionConversation("sel-safari-01", {
        fromFloatingSelectionWindow: true,
      });
    expect(failedRes).toBeNull();
    expect(bridgeSpy).not.toHaveBeenCalled();

    // Case 2: REST returns unconfirmed payload (still type: 'selection' / non-null expiresAt)
    const unconfirmedConv: Conversation = {
      ...useAppStore.getState().sync.conversations["sel-safari-01"]!,
      type: "selection",
      expiresAt: Date.now() + 1000,
    };
    vi.spyOn(mock, "promoteSelection").mockResolvedValueOnce({
      conversation: unconfirmedConv,
      latestCursor: 50,
    });

    const unconfirmedRes = await useAppStore
      .getState()
      .promoteSelectionConversation("sel-safari-01", {
        fromFloatingSelectionWindow: true,
      });
    expect(unconfirmedRes).toBeNull();
    expect(bridgeSpy).not.toHaveBeenCalled();
  });

  it("discards late REST promote 200 OK with ZERO IPC invocation when account switches while promote is in flight", async () => {
    window.localStorage.clear();
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    await useAppStore.getState().boot(mock);

    const deferredPromote = createDeferred<PromoteSelectionResponse>();
    vi.spyOn(mock, "promoteSelection").mockImplementationOnce(
      () => deferredPromote.promise,
    );
    const bridgeSpy = vi.spyOn(nativeBridge, "promoteSelectionToMainWindow");

    const promoteTask = useAppStore
      .getState()
      .promoteSelectionConversation("sel-safari-01", {
        fromFloatingSelectionWindow: true,
      });

    // Switch account while REST promote is still pending
    await useAppStore.getState().switchMockAccountRole("member");
    expect(useAppStore.getState().user?.role).toBe("member");

    // Now resolve the stale Admin promote response
    const now = Date.now();
    deferredPromote.resolve({
      conversation: {
        id: "sel-safari-01",
        type: "chat",
        title: "Promoted Safari Selection",
        providerId: "prov-1",
        modelId: "gpt-5.4-mini",
        pinned: false,
        expiresAt: null,
        promotedAt: now,
        sourcePlatform: "macos",
        sourceApp: "Safari",
        selectionPresetId: "translate",
        version: 10,
        createdAt: now - 5_000,
        updatedAt: now,
        deletedAt: null,
        purgedAt: null,
      },
      latestCursor: 51,
    });

    const result = await promoteTask;
    expect(result).toBeNull();
    expect(bridgeSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().sync.conversations["sel-safari-01"]).toBeUndefined();
    expect(useAppStore.getState().activeConversationId).not.toBe("sel-safari-01");
  });

  it("wires real Tauri v2 listen/invoke runtime cleanly (separated from Web simulator) for native://intent-queued wakeup & deduplication", async () => {
    window.localStorage.clear();

    const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
    const invokedCmds: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let queuedNativeIntents: NativeIntent[] = [];
    let unlistenCallCount = 0;

    const fakeTauriRuntime: TauriRuntimeAdapter = {
      getWindowLabel: () => "main",
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        invokedCmds.push({ cmd, args });
        if (cmd === "secure_store_load") return { entries: {} } as T;
        if (cmd === TAURI_COMMANDS.GET_PLATFORM_CAPABILITIES) {
          return {
            platform: "macos",
            supportsGlobalSelection: true,
            supportsFloatingMiniToolbar: true,
            supportsProcessTextMenu: false,
            supportsBackgroundSync: true,
            supportsAccessibilityPermission: true,
            appVersion: "0.1.0",
            osVersion: "macOS 15",
          } as T;
        }
        if (cmd === TAURI_COMMANDS.GET_LAUNCH_CONTEXT) {
          return { mode: "main" } as T;
        }
        if (cmd === TAURI_COMMANDS.GET_MAC_PERMISSIONS) {
          return { accessibility: "granted" } as T;
        }
        if (cmd === TAURI_COMMANDS.TAKE_PENDING_NATIVE_INTENTS) {
          const batch = [...queuedNativeIntents];
          queuedNativeIntents = [];
          return { intents: batch } as T;
        }
        return undefined as T;
      },
      async listen<T>(
        event: string,
        handler: (event: { payload: T }) => void,
      ): Promise<() => void> {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        const wrapped = handler as (event: { payload: unknown }) => void;
        set.add(wrapped);
        return () => {
          unlistenCallCount += 1;
          set?.delete(wrapped);
        };
      },
    };

    const emitNative = (event: string, payload: unknown) => {
      for (const cb of listeners.get(event) ?? []) {
        cb({ payload });
      }
    };

    nativeBridge.setTauriRuntimeForTests(fakeTauriRuntime);
    expect(nativeBridge.isNativeTauri()).toBe(true);

    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    await useAppStore.getState().boot(mock);

    // Wait for async Tauri `listen()` registrations to resolve
    await Promise.resolve();
    expect(listeners.has(TAURI_EVENTS.NATIVE_INTENT_QUEUED)).toBe(true);

    // Enqueue a real native open_conversation intent + emit native://intent-queued via Tauri listen (NOT DOM CustomEvent)
    queuedNativeIntents = [
      {
        id: "native-intent-open-42",
        receivedAt: Date.now(),
        kind: "open_conversation",
        payload: { conversationId: "conv-native-42", focusMessageId: null },
      },
    ];
    emitNative(TAURI_EVENTS.NATIVE_INTENT_QUEUED, {});
    await new Promise((r) => setTimeout(r, 10));

    expect(useAppStore.getState().activeConversationId).toBe("conv-native-42");
    expect(
      invokedCmds.some((c) => c.cmd === TAURI_COMMANDS.TAKE_PENDING_NATIVE_INTENTS),
    ).toBe(true);

    // Duplicate delivery of the exact same intent.id MUST be deduplicated cleanly
    useAppStore.getState().selectConversation("conv-other");
    queuedNativeIntents = [
      {
        id: "native-intent-open-42",
        receivedAt: Date.now(),
        kind: "open_conversation",
        payload: { conversationId: "conv-native-42", focusMessageId: null },
      },
    ];
    emitNative(TAURI_EVENTS.NATIVE_INTENT_QUEUED, {});
    await new Promise((r) => setTimeout(r, 10));
    expect(useAppStore.getState().activeConversationId).toBe("conv-other");

    // Verify native://selection-window-hidden listens via Tauri and unsubscribes cleanly
    const hiddenEvents: string[] = [];
    const unsubHidden = nativeBridge.onSelectionWindowHidden((ev) => {
      hiddenEvents.push(ev.reason);
    });
    await Promise.resolve();
    emitNative(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, {
      selectionId: "sel-1",
      reason: "outside_click",
    });
    expect(hiddenEvents).toEqual(["outside_click"]);

    unsubHidden();
    expect(unlistenCallCount).toBeGreaterThanOrEqual(1);
    emitNative(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, {
      selectionId: "sel-2",
      reason: "escape",
    });
    expect(hiddenEvents).toEqual(["outside_click"]);
  });

  it("parses normalized SSE streams with : ping comments and late citation events before done", async () => {
    const sseWire = [
      ": ping - keepalive\n\n",
      'data: {"type":"start","requestId":"r1","modelId":"gemini-2.5-flash"}\n\n',
      'data: {"type":"delta","text":"Hello "}\n\n',
      ": ping\n\n",
      'data: {"type":"delta","text":"OmniSpark!"}\n\n',
      'data: {"type":"citation","citation":{"index":1,"title":"Docs","url":"https://v2.tauri.app","domain":"v2.tauri.app","snippet":"Ref"}}\n\n',
      'data: {"type":"done","finishReason":"stop"}\n\n',
    ];

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseWire) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });

    const events = [];
    for await (const ev of parseNormalizedSseStream(
      stream,
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "delta",
      "delta",
      "citation",
      "done",
    ]);
  });
});
