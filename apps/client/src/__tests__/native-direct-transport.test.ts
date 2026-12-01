import type { OwnProviderView, ProxyChatRequest } from "@omnispark/shared";
import { fetch as httpFetch } from "@tauri-apps/plugin-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { NativeBridgeService, nativeBridge } from "../services/tauri-bridge.js";
import { nativeRuntime } from "./native-fixture.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

afterEach(() => {
  nativeBridge.setTauriRuntimeForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("native direct chat transport", () => {
  it("streams from a confirmed custom origin when browser fetch is blocked", async () => {
    const f = nativeRuntime("main", "macos");
    const browserFetch = vi.fn(async () => { throw new TypeError("Blocked by WebView policy"); });
    const nativeFetch = vi.fn(async () => new Response(
      'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ));
    f.runtime.fetch = nativeFetch;
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    vi.stubGlobal("fetch", browserFetch);
    const provider: OwnProviderView = {
      id: "direct", name: "Direct", kind: "openrouter", routeMode: "direct", isShared: false,
      baseUrl: "https://native.example.com/v1", models: [], hasApiKey: false, apiKeyHint: null,
      sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
    };
    const request: ProxyChatRequest = {
      providerId: "direct", modelId: "chat", enableNativeWebSearch: false,
      messages: [{ role: "user", content: "Reply OK", attachmentIds: [] }],
    };
    const events = [];
    for await (const event of new RealBackendAdapter().streamChat(
      provider, request, new AbortController().signal,
      { apiKey: "synthetic-test-key", confirmedOrigin: "https://native.example.com" },
    )) events.push(event);

    expect(browserFetch).not.toHaveBeenCalled();
    expect(nativeFetch).toHaveBeenCalledOnce();
    expect(events).toContainEqual({ type: "delta", text: "OK" });
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("keeps credentials on the chosen origin by disabling native redirects", async () => {
    vi.mocked(httpFetch).mockResolvedValueOnce(new Response("OK"));
    const signal = new AbortController().signal;
    await new NativeBridgeService().fetchDirectUpstream("https://native.example.com/v1/chat/completions", {
      method: "POST", credentials: "omit", redirect: "error", signal,
    });
    expect(httpFetch).toHaveBeenCalledWith("https://native.example.com/v1/chat/completions", expect.objectContaining({
      credentials: "omit", redirect: "error", signal, maxRedirections: 0, connectTimeout: 5_000,
    }));
  });
});
