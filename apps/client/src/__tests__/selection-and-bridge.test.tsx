import { TAURI_COMMANDS, type Conversation } from "@omnispark/shared";
import { describe, expect, it, vi } from "vitest";
import {
  MockBackendAdapter,
   nativeBridge,
  parseNormalizedSseStream,
  selectActiveChatConversations,
  selectActiveSelectionConversations,
} from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

describe("7-day selection expiry hiding, atomic promotion order, SSE & Tauri intent queue", () => {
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
        expiresAt: serverNow, // expiresAt === serverNow -> MUST be hidden immediately!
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
        callOrder.push(`tauri:${TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW}:${payload.conversationId}`);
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

    // Promoted conversation now appears in formal chat tab and activeConversationId points to it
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

  it("deduplicates pending native intents by intent.id across repeated wakeups", async () => {
    const { NativeBridgeService } = await import("../services/tauri-bridge.js");
    const isolatedBridge = new NativeBridgeService();
    const duplicateId = "intent-dup-001";
    isolatedBridge.enqueueSimulatedIntent({
      id: duplicateId,
      receivedAt: Date.now(),
      kind: "open_conversation",
      payload: { conversationId: "conv-welcome-01", focusMessageId: null },
    });
    isolatedBridge.enqueueSimulatedIntent({
      id: duplicateId,
      receivedAt: Date.now(),
      kind: "open_conversation",
      payload: { conversationId: "conv-welcome-01", focusMessageId: null },
    });

    const drained = await isolatedBridge.drainDeduplicatedIntents();
    expect(drained).toHaveLength(1);
    expect(drained[0]?.id).toBe(duplicateId);

    // Even if native queue re-delivers the same intent ID later, it is ignored
    isolatedBridge.enqueueSimulatedIntent({
      id: duplicateId,
      receivedAt: Date.now(),
      kind: "open_conversation",
      payload: { conversationId: "conv-welcome-01", focusMessageId: null },
    });
    const secondDrain = await isolatedBridge.drainDeduplicatedIntents();
    expect(secondDrain).toHaveLength(0);
  });

  it("parses normalized SSE streams with : ping comments and late citation events before done", async () => {
    const sseWire = [
      ': ping - keepalive\n\n',
      'data: {"type":"start","requestId":"r1","modelId":"gemini-2.5-flash"}\n\n',
      'data: {"type":"delta","text":"Hello "}\n\n',
      ': ping\n\n',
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
