import { DEFAULT_SELECTION_PRESETS, type AuthTokenResponse, type Conversation, type OwnProviderView, type ProxyChatRequest } from "@omnispark/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { createInitialSyncSnapshot } from "../services/sync-engine.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { useAppStore } from "../store/app-store.js";
import { deferred, nativeRuntime, nativeTokens, nativeUser } from "./native-fixture.js";

const provider: OwnProviderView = {
  id: "proxy", name: "Proxy", kind: "openai_compatible", routeMode: "vps_proxy", isShared: false,
  baseUrl: null, hasApiKey: true, apiKeyHint: null, sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
  models: [{ id: "model", label: "Model", supportsVision: false, supportsReasoning: false, supportsNativeWebSearch: false }],
};
const event = {
  selectionId: "selection-1", text: "hello", truncated: false,
  anchorRect: { x: 20, y: 20, width: 40, height: 20 },
  monitor: { scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  placement: "below", sourceApp: "com.apple.Safari", sourceAppName: "Safari", selectionMethod: "ax",
};
function serverConversation(userId: string): Conversation {
  return {
    id: `server-${userId}`, type: "chat", title: userId, providerId: "proxy", modelId: "model",
    pinned: false, expiresAt: null, promotedAt: null, sourcePlatform: "macos", sourceApp: null,
    selectionPresetId: null, version: 1, createdAt: 1, updatedAt: 1, deletedAt: null, purgedAt: null,
  };
}
let adapter: RealBackendAdapter;
beforeEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  nativeBridge.resetConsumedIntentDeduplication(); localStorage.clear(); sessionStorage.clear();
  useAppStore.setState({ toastMessage: null });
});
afterEach(async () => {
  await useAppStore.getState().logoutAndPurge();
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function setup(initial?: AuthTokenResponse) {
  const f = nativeRuntime("selection");
  if (initial) f.entries["session:native_tokens"] = JSON.stringify(initial);
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const tokens = f.entries["session:native_tokens"] ? JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse : null;
    if (url.pathname.endsWith("/logout")) return new Response(null, { status: 204 });
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${tokens?.accessToken}`) {
      return Response.json({ error: { code: "unauthorized", message: "Expired", retryable: false } }, { status: 401 });
    }
    if (url.pathname === "/api/auth/me") return Response.json(tokens);
    if (url.pathname === "/api/providers") return Response.json({ providers: [provider] });
    if (url.pathname === "/api/sync/pull") return Response.json({
      mode: url.searchParams.get("mode"), syncEpoch: "epoch", snapshotCursor: url.searchParams.get("mode") === "full" ? 0 : null,
      nextCursor: 0, minValidCursor: 0, resetRequired: false, hasMore: false, serverTime: Date.now(),
      conversations: url.searchParams.get("mode") === "full" ? [serverConversation(tokens!.user.id)] : [], messages: [], preferences: null,
    });
    if (url.pathname === "/api/sync/push") {
      const req = JSON.parse(init!.body as string);
      return Response.json({ syncEpoch: "epoch", latestCursor: 1, serverTime: Date.now(),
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
  adapter = new RealBackendAdapter("https://app.example.com");
  const connect = vi.spyOn(adapter, "connectRealtime");
  await useAppStore.getState().boot(adapter);
  return { ...f, fetchMock, connect };
}
const runPreset = (extra: { existingConversationId?: string; isCurrent?: () => boolean } = {}) =>
  useAppStore.getState().runSelectionStream({ text: "hello", preset: DEFAULT_SELECTION_PRESETS[0]!, sourcePlatform: "macos", sourceApp: "Safari", ...extra });

describe("PR7 P1-2 and P2 selection session lifecycle", () => {
  it("R2: adopts main's first login before a preset, streams and pushes via HTTP without any WebSocket", async () => {
    const f = await setup();
    expect(useAppStore.getState().user).toBeNull();
    expect(f.fetchMock).not.toHaveBeenCalled();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("main-login"));
    const result = await runPreset();
    expect(result?.replyMarkdown).toBe("answer");
    expect(useAppStore.getState()).toMatchObject({ user: { id: nativeUser.id }, deviceId: "native-device" });
    expect(f.fetchMock.mock.calls.some(([url]) => String(url).includes("/api/sync/push"))).toBe(true);
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load")).toHaveLength(2);
    expect(f.invoke.mock.calls.some(([cmd]) => cmd.startsWith("secure_store_") && cmd !== "secure_store_load")).toBe(false);
  });

  it("reloads on native toolbar show and adopts an account/device switch before another preset", async () => {
    const f = await setup(nativeTokens());
    expect(Object.keys(useAppStore.getState().sync.conversations)).toEqual([`server-${nativeUser.id}`]);
    const next = { ...nativeTokens("account-b"), user: { ...nativeUser, id: "user-b" }, deviceId: "device-b" };
    f.entries["session:native_tokens"] = JSON.stringify(next);
    f.emit("native://selection-toolbar-show", event);
    await vi.waitFor(() => expect(useAppStore.getState().user?.id).toBe("user-b"));
    await useAppStore.getState().refreshSelectionSession();
    expect(useAppStore.getState().deviceId).toBe("device-b");
    expect(useAppStore.getState().sync.conversations[`server-${nativeUser.id}`]).toBeUndefined();
    expect(useAppStore.getState().sync.conversations["server-user-b"]).toBeDefined();
    expect((await runPreset())?.replyMarkdown).toBe("answer");
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.fetchMock.mock.calls.some(([url]) => String(url).includes("/auth/refresh"))).toBe(false);
  });

  it("rebuilds the view after main logs in again as the same user on a new device", async () => {
    const f = await setup(nativeTokens());
    await runPreset({ existingConversationId: "old-device-conversation" });
    f.entries["session:native_tokens"] = JSON.stringify({ ...nativeTokens("new-device"), deviceId: "device-new" });
    const result = await runPreset({ existingConversationId: "old-device-conversation" });
    expect(useAppStore.getState().deviceId).toBe("device-new");
    expect(result?.conversationId).not.toBe("old-device-conversation");
    expect(useAppStore.getState().sync.conversations["old-device-conversation"]).toBeUndefined();
  });

  it("adopts main logout, clears only the view, and tells an unauthenticated preset user to log in", async () => {
    const f = await setup(nativeTokens());
    delete f.entries["session:native_tokens"];
    f.emit("native://selection-toolbar-show", event);
    await vi.waitFor(() => expect(useAppStore.getState().user).toBeNull());
    expect(useAppStore.getState().sync.pendingBatches).toEqual([]);
    expect(await runPreset()).toBeNull();
    expect(useAppStore.getState().toastMessage?.text).toContain("主窗口登录");
    expect(f.invoke.mock.calls.every(([cmd]) => !["secure_store_set", "secure_store_remove", "secure_store_clear_prefix"].includes(cmd))).toBe(true);
  });

  it("never hydrates, overwrites or deletes main's cached offline queue/drafts", async () => {
    const key = `omnispark.sync_cache.v2.${nativeUser.id}`;
    const mainSnapshot = { ...createInitialSyncSnapshot(), pendingBatches: [{ idempotencyKey: "main-offline-edit" }] };
    const raw = JSON.stringify({ ownerUserId: nativeUser.id, snapshot: mainSnapshot });
    localStorage.setItem(key, raw);
    localStorage.setItem(`omnispark.composer_drafts.v2.${nativeUser.id}`, '{"main":"unsent draft"}');
    const f = await setup(nativeTokens());
    expect(useAppStore.getState().sync.pendingBatches).toEqual([]);
    await runPreset();
    expect(localStorage.getItem(key)).toBe(raw);
    sessionStorageVault.setSyncSnapshot(nativeUser.id, { maliciousOverwrite: true });
    sessionStorageVault.setDraft(nativeUser.id, "main", "overwrite");
    sessionStorageVault.purgeAllSessionData();
    expect(localStorage.getItem(key)).toBe(raw);
    expect(localStorage.getItem(`omnispark.composer_drafts.v2.${nativeUser.id}`)).toBe('{"main":"unsent draft"}');
    expect(f.connect).not.toHaveBeenCalled();
  });

  it("coalesces concurrent lifecycle reloads and ignores a pending snapshot after local logout", async () => {
    const f = await setup();
    const load = deferred<unknown>();
    f.invoke.mockImplementationOnce(() => load.promise);
    const first = useAppStore.getState().refreshSelectionSession();
    const second = useAppStore.getState().refreshSelectionSession();
    await vi.waitFor(() => expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load")).toHaveLength(2));
    await useAppStore.getState().logoutAndPurge();
    load.resolve({ entries: { "session:native_tokens": JSON.stringify(nativeTokens("late")) } });
    await Promise.all([first, second]);
    expect(useAppStore.getState().user).toBeNull();
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
  });

  it("does not start a preset whose panel was hidden while session reconciliation was pending", async () => {
    const f = await setup(nativeTokens());
    const load = deferred<unknown>(); f.invoke.mockImplementationOnce(() => load.promise);
    let current = true;
    const result = runPreset({ isCurrent: () => current });
    current = false;
    load.resolve({ entries: { ...f.entries } });
    expect(await result).toBeNull();
    expect(f.fetchMock.mock.calls.some(([url]) => String(url).includes("/proxy/"))).toBe(false);
  });

  it("starts proactive renewal when main completes native login, and stops it on logout", async () => {
    vi.useFakeTimers();
    try {
      const f = nativeRuntime("main");
      f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
      nativeBridge.setTauriRuntimeForTests(f.runtime);
      const fetchMock = vi.fn(async (url: unknown) => {
        if (String(url).endsWith("/logout")) return new Response(null, { status: 204 });
        if (String(url).endsWith("/refresh")) return Response.json(nativeTokens("proactive"));
        if (String(url).endsWith("/me")) return Response.json(nativeTokens());
        return Response.json({ providers: [] });
      });
      vi.stubGlobal("fetch", fetchMock);
      adapter = new RealBackendAdapter("https://app.example.com");
      vi.spyOn(adapter, "connectRealtime").mockReturnValue({ sendAck: () => undefined, disconnect: () => undefined });
      await useAppStore.getState().boot(adapter);
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      expect(JSON.parse(f.entries["session:native_tokens"]!).accessToken).toBe("access-proactive");
      await useAppStore.getState().logoutAndPurge();
      const calls = fetchMock.mock.calls.length;
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
