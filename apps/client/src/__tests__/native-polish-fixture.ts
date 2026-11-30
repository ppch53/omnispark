import type { AuthTokenResponse, OwnProviderView } from "@omnispark/shared";
import { vi } from "vitest";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { nativeRuntime, nativeTokens } from "./native-fixture.js";

export const polishProvider: OwnProviderView = {
  id: "proxy", name: "Proxy", kind: "openai_compatible", routeMode: "vps_proxy", isShared: false,
  baseUrl: null, hasApiKey: true, apiKeyHint: null, sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
  models: [{ id: "model", label: "Model", supportsVision: false, supportsReasoning: false, supportsNativeWebSearch: false }],
};
export const toolbarEvent = {
  selectionId: "selection-1", text: "hello", truncated: false,
  anchorRect: { x: 20, y: 20, width: 40, height: 20 },
  monitor: { scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  placement: "below", sourceApp: "com.apple.Safari", sourceAppName: "Safari", selectionMethod: "ax",
};

export function polishRuntime(label = "selection", options: { providersGate?: Promise<void>; pushGate?: Promise<void> } = {}) {
  const f = nativeRuntime(label, label === "selection" ? "macos" : "android");
  f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
  const baseInvoke = f.invoke.getMockImplementation()!;
  f.invoke.mockImplementation(async (cmd, args) => cmd === "expand_selection_window"
    ? { placement: "below", frame: { x: 0, y: 0, width: 440, height: 290 } }
    : baseInvoke(cmd, args));
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  const requests: Array<{ path: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ path: url.pathname, init });
    if (url.pathname.endsWith("/logout")) return new Response(null, { status: 204 });
    if (url.pathname === "/api/auth/me") return Response.json(JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse);
    if (url.pathname === "/api/providers") {
      await options.providersGate;
      return Response.json({ providers: [polishProvider] });
    }
    if (url.pathname === "/api/sync/pull") return Response.json({
      mode: url.searchParams.get("mode"), syncEpoch: "epoch", snapshotCursor: url.searchParams.get("mode") === "full" ? 0 : null,
      nextCursor: 0, minValidCursor: 0, resetRequired: false, hasMore: false, serverTime: Date.now(),
      conversations: [], messages: [], preferences: null,
    });
    if (url.pathname === "/api/sync/push") {
      await options.pushGate;
      const req = JSON.parse(init!.body as string);
      return Response.json({ syncEpoch: "epoch", latestCursor: 0, serverTime: Date.now(),
        acceptedConversationIds: req.conversations.map((c: { id: string }) => c.id),
        acceptedMessageIds: req.messages.map((m: { id: string }) => m.id), acceptedPreferences: false, rejected: [],
      });
    }
    if (url.pathname === "/api/proxy/chat/completions") return new Response(
      'data: {"type":"delta","text":"answer"}\n\ndata: {"type":"done","finishReason":"stop"}\n\n',
    );
    throw Error(`Unexpected request ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const adapter = new RealBackendAdapter("https://app.example.com");
  vi.spyOn(adapter, "connectRealtime").mockReturnValue({ sendAck: () => undefined, disconnect: () => undefined });
  return { ...f, adapter, fetchMock, requests,
    proxyCalls: () => requests.filter(r => r.path === "/api/proxy/chat/completions").length,
  };
}
