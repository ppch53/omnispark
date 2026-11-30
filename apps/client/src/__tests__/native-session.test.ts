import type { OwnProviderView, ProxyChatRequest } from "@omnispark/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSecureCredentialWrites, resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { deferred, nativeRuntime, nativeTokens, nativeUser } from "./native-fixture.js";

const unauthorized = () => Response.json({ error: { code: "unauthorized", message: "Expired", retryable: false } }, { status: 401 });
const provider: OwnProviderView = {
  id: "proxy", kind: "openai_compatible", name: "Proxy", isShared: false,
  routeMode: "vps_proxy", baseUrl: null, models: [], hasApiKey: true,
  apiKeyHint: null, sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
};
const request: ProxyChatRequest = {
  providerId: "proxy", modelId: "model", messages: [{ role: "user", content: "hi", attachmentIds: [] }], enableNativeWebSearch: false,
};

beforeEach(() => {
  resetSecureCredentialBackendForTests(); nativeBridge.setTauriRuntimeForTests(null);
  localStorage.clear();
});
afterEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function setup(label = "selection") {
  const f = nativeRuntime(label);
  f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  await nativeBridge.initializeSecureCredentialStorage();
  return { ...f, adapter: new RealBackendAdapter("https://app.example.com") };
}

describe("M3 refresh ownership", () => {
  it("coalesces main-window rotation and durably saves the new pair before retry", async () => {
    const f = await setup("main");
    const refresh = deferred<Response>();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/auth/refresh")) return refresh.promise;
      return new Headers(init?.headers).get("Authorization") === "Bearer access-new"
        ? Response.json({ providers: [] }) : unauthorized();
    });
    vi.stubGlobal("fetch", fetchMock);
    const requests = Promise.all([f.adapter.listProviders(), f.adapter.listProviders()]);
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/refresh"))).toHaveLength(1));
    refresh.resolve(Response.json(nativeTokens("new")));
    await requests;
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-new");
    const rotation = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/api/auth/refresh"))!;
    expect(JSON.parse(rotation[1]!.body as string)).toEqual({ refreshToken: "refresh-token-old" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("reloads selection credentials once for concurrent JSON 401s and never rotates or writes", async () => {
    const f = await setup();
    const mainCache = JSON.stringify({ ownerUserId: nativeUser.id, snapshot: { offline: "keep" } });
    localStorage.setItem(`omnispark.sync_cache.v2.${nativeUser.id}`, mainCache);
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("new"));
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) =>
      new Headers(init?.headers).get("Authorization") === "Bearer access-new"
        ? Response.json({ providers: [] }) : unauthorized());
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([f.adapter.listProviders(), f.adapter.listProviders()]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(f.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["secure_store_load", "secure_store_load"]);
    expect(localStorage.getItem(`omnispark.sync_cache.v2.${nativeUser.id}`)).toBe(mainCache);
    expect(sessionStorageVault.getSyncSnapshot(nativeUser.id)).toBeNull();
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("/refresh"))).toBe(true);
  });

  it("stops after one selection retry, prompts main and preserves the shared vault/offline queue", async () => {
    const f = await setup();
    const mainCache = JSON.stringify({ ownerUserId: nativeUser.id, snapshot: { offline: "keep" } });
    localStorage.setItem(`omnispark.sync_cache.v2.${nativeUser.id}`, mainCache);
    const fetchMock = vi.fn(async () => unauthorized());
    vi.stubGlobal("fetch", fetchMock);
    await expect(f.adapter.listProviders()).rejects.toMatchObject({ code: "main_window_refresh_required", message: expect.stringContaining("主窗口") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls).toHaveLength(2);
    expect(localStorage.getItem(`omnispark.sync_cache.v2.${nativeUser.id}`)).toBe(mainCache);
    expect(sessionStorageVault.getSyncSnapshot(nativeUser.id)).toBeNull();
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-old");
  });

  it.each(["device", "user"])("does not replay an old selection request as a changed %s", async (changed) => {
    const f = await setup();
    const next = nativeTokens("new");
    if (changed === "device") next.deviceId = "another-device";
    else next.user = { ...nativeUser, id: "another-user" };
    f.entries["session:native_tokens"] = JSON.stringify(next);
    const fetchMock = vi.fn(async () => unauthorized());
    vi.stubGlobal("fetch", fetchMock);
    await expect(f.adapter.listProviders()).rejects.toMatchObject({ code: "main_window_refresh_required" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sessionStorageVault.getNativeTokens()?.user.id).toBe(nativeUser.id);
    expect(sessionStorageVault.getNativeTokens()?.deviceId).toBe("native-device");
  });

  it.each([false, true])("bounds selection proxy SSE retry (latest token succeeds: %s)", async (succeed) => {
    const f = await setup();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("new"));
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (succeed && new Headers(init?.headers).get("Authorization") === "Bearer access-new") {
        return new Response('data: {"type":"done","finishReason":"stop"}\n\n');
      }
      return unauthorized();
    });
    vi.stubGlobal("fetch", fetchMock);
    const events = [];
    for await (const event of f.adapter.streamChat(provider, request, new AbortController().signal)) events.push(event);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("/refresh"))).toBe(true);
    expect(events.at(-1)).toMatchObject(succeed ? { type: "done" } : { type: "error", retryable: false, message: expect.stringContaining("主窗口") });
  });

  it("also guards the separate native-logout retry path without refreshing or wiping main's credentials", async () => {
    const f = await setup();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("new"));
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) =>
      new Headers(init?.headers).get("Authorization") === "Bearer access-new" ? new Response(null, { status: 204 }) : unauthorized());
    vi.stubGlobal("fetch", fetchMock);
    await f.adapter.logout();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([url]) => String(url).endsWith("/api/auth/logout"))).toBe(true);
    expect(f.invoke.mock.calls.every(([cmd]) => cmd === "secure_store_load")).toBe(true);
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.entries["session:native_tokens"]).toBeDefined();
  });

  it("ignores URL launch modes for ownership: Android main process-text may rotate; unknown native labels fail closed", async () => {
    const f = await setup("main");
    history.replaceState(null, "", "/?view=process_text_sheet&platform=android");
    const fetchMock = vi.fn(async () => Response.json(nativeTokens("new")));
    vi.stubGlobal("fetch", fetchMock);
    await f.adapter.refreshSession();
    expect(fetchMock).toHaveBeenCalledWith("https://app.example.com/api/auth/refresh", expect.anything());
    nativeBridge.setTauriRuntimeForTests({ ...f.runtime, getWindowLabel: undefined });
    history.replaceState(null, "", "/?view=main");
    expect(nativeBridge.isMainWindow()).toBe(false);
    history.replaceState(null, "", "/");
  });

  it("does not resurrect tokens after logout while a selection reload is pending", async () => {
    const f = await setup();
    const load = deferred<unknown>();
    f.invoke.mockImplementationOnce(() => load.promise);
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => String(url).endsWith("/logout") ? new Response(null, { status: 204 }) : unauthorized()));
    const requestResult = f.adapter.listProviders().catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledTimes(2));
    const logout = f.adapter.logout();
    load.resolve({ entries: { "session:native_tokens": JSON.stringify(nativeTokens("new")) } });
    await requestResult; await logout; await flushSecureCredentialWrites();
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.invoke.mock.calls.every(([cmd]) => cmd === "secure_store_load")).toBe(true);
  });

  it("runs two independent WebView module realms against one OS vault with only one refresh-token consumer", async () => {
    const f = nativeRuntime();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    const implementation = f.invoke.getMockImplementation()!;
    const persisted = deferred<void>();
    let loads = 0;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_load" && ++loads > 2) await persisted.promise;
      const result = await implementation(cmd, args);
      if (cmd === "secure_store_set") persisted.resolve(undefined);
      return result;
    });
    vi.resetModules();
    const mainBridge = (await import("../services/tauri-bridge.js")).nativeBridge;
    const MainAdapter = (await import("../services/real-adapter.js")).RealBackendAdapter;
    mainBridge.setTauriRuntimeForTests(f.runtime);
    await mainBridge.initializeSecureCredentialStorage();
    vi.resetModules();
    const selectionBridge = (await import("../services/tauri-bridge.js")).nativeBridge;
    const SelectionAdapter = (await import("../services/real-adapter.js")).RealBackendAdapter;
    selectionBridge.setTauriRuntimeForTests({ ...f.runtime, getWindowLabel: () => "selection" });
    await selectionBridge.initializeSecureCredentialStorage();
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/api/auth/refresh")) return Response.json(nativeTokens("new"));
      return new Headers(init?.headers).get("Authorization") === "Bearer access-new" ? Response.json({ providers: [] }) : unauthorized();
    });
    vi.stubGlobal("fetch", fetchMock);
    await Promise.all([new MainAdapter("https://app.example.com").listProviders(), new SelectionAdapter("https://app.example.com").listProviders()]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/refresh"))).toHaveLength(1);
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_set")).toHaveLength(1);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-new");
  });
});
