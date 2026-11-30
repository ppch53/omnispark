import type { OwnProviderView, ProxyChatRequest } from "@omnispark/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSecureCredentialWrites, flushSecureCredentialWrites, localDirectKeyVault, resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { NativeCredentialBackend } from "../lib/native-credential-backend.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { deferred, nativeRuntime, nativeTokens, nativeUser } from "./native-fixture.js";

const unauthorized = () => Response.json({ error: { code: "unauthorized", message: "Expired", retryable: false } }, { status: 401 });
const directKey = JSON.stringify({ apiKey: "retained-direct-key", confirmedOrigin: "https://api.openai.com" });
const provider: OwnProviderView = {
  id: "proxy", name: "Proxy", kind: "openai_compatible", routeMode: "vps_proxy",
  isShared: false, baseUrl: null, models: [], hasApiKey: true, apiKeyHint: null,
  sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
};
const request: ProxyChatRequest = {
  providerId: "proxy", modelId: "model", messages: [{ role: "user", content: "hi", attachmentIds: [] }], enableNativeWebSearch: false,
};
beforeEach(() => {
  resetSecureCredentialBackendForTests(); nativeBridge.setTauriRuntimeForTests(null);
  localStorage.clear(); sessionStorage.clear();
});
afterEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function setup() {
  const f = nativeRuntime("main");
  f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
  f.entries["direct_key:native-user:provider"] = directKey;
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  await nativeBridge.initializeSecureCredentialStorage();
  sessionStorageVault.setSyncSnapshot(nativeUser.id, { pendingBatches: ["offline-edit"] });
  return { ...f, adapter: new RealBackendAdapter("https://app.example.com") };
}

describe("PR7 P1-3 refresh/storage failure recovery", () => {
  it.each(["network", "timeout", 500, 429, "unknown401", "unknown403"] as const)("preserves tokens, keys and offline work when refresh fails with %s", async (failure) => {
    const f = await setup();
    const snapshot = { ...f.entries };
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      if (!String(url).endsWith("/api/auth/refresh")) return unauthorized();
      if (failure === "network") throw new TypeError("Failed to fetch");
      if (failure === "timeout") throw new DOMException("Timed out", "TimeoutError");
      const status = failure === "unknown401" ? 401 : failure === "unknown403" ? 403 : failure;
      return Response.json({ error: { code: "temporarily_unavailable", message: "Try later", retryable: true } }, { status });
    }));
    await expect(f.adapter.listProviders()).rejects.toBeTruthy();
    expect(f.entries).toEqual(snapshot);
    expect(sessionStorageVault.getNativeTokens()?.refreshToken).toBe("refresh-token-old");
    expect(localDirectKeyVault.getKey(nativeUser.id, "provider")).toBe("retained-direct-key");
    expect(sessionStorageVault.getSyncSnapshot(nativeUser.id)).toEqual({ pendingBatches: ["offline-edit"] });
    expect(f.invoke.mock.calls.some(([cmd]) => cmd.includes("remove") || cmd.includes("clear"))).toBe(false);
  });

  it.each([[401, "unauthorized"], [401, "refresh_token_reused"], [403, "account_disabled"]] as const)("applies the correct local cleanup for explicit refresh %s %s", async (status, code) => {
    const f = await setup();
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => String(url).endsWith("/api/auth/refresh")
      ? Response.json({ error: { code, message: "Login required", retryable: false } }, { status }) : unauthorized()));
    await expect(f.adapter.listProviders()).rejects.toMatchObject({ status, code });
    expect(f.entries["session:native_tokens"]).toBeUndefined();
    if (code === "refresh_token_reused") {
      expect(f.entries["direct_key:native-user:provider"]).toBeUndefined();
      expect(sessionStorageVault.getSyncSnapshot(nativeUser.id)).toBeNull();
    } else {
      expect(f.entries["direct_key:native-user:provider"]).toBe(directKey);
      expect(sessionStorageVault.getSyncSnapshot(nativeUser.id)).toEqual({ pendingBatches: ["offline-edit"] });
    }
  });

  it("R3: isolates an unobserved earlier direct-key write failure from a successful rotation", async () => {
    const f = await setup();
    const impl = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set" && (args?.payload as { key: string }).key.startsWith("direct_key:")) throw Error("storage full");
      return impl(cmd, args);
    });
    localDirectKeyVault.setKey(nativeUser.id, "failed-key", "new-key", "https://api.openai.com");
    await vi.waitFor(() => expect(f.invoke.mock.calls.some(([cmd]) => cmd === "secure_store_set")).toBe(true));
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/api/auth/refresh")) return Response.json(nativeTokens("rotated"));
      return new Headers(init?.headers).get("Authorization") === "Bearer access-rotated" ? Response.json({ providers: [] }) : unauthorized();
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(f.adapter.listProviders()).resolves.toEqual({ providers: [] });
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-rotated");
    expect(f.entries["direct_key:native-user:provider"]).toBe(directKey);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/refresh"))).toHaveLength(1);
  });

  it("keeps a freshly rotated pair in memory if its own Keychain write fails", async () => {
    const f = await setup();
    const impl = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set") throw Error("keychain unavailable");
      return impl(cmd, args);
    });
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => String(url).endsWith("/refresh")
      ? Response.json(nativeTokens("rotated"))
      : new Headers(init?.headers).get("Authorization") === "Bearer access-rotated" ? Response.json({ providers: [] }) : unauthorized()));
    await expect(f.adapter.listProviders()).resolves.toEqual({ providers: [] });
    expect(sessionStorageVault.getPendingNativeTokenWriteRetryAt()).not.toBeNull();
    expect(sessionStorageVault.getNativeTokens()?.refreshToken).toBe("refresh-token-rotated");
    expect(f.entries["direct_key:native-user:provider"]).toBe(directKey);
    expect(f.invoke.mock.calls.some(([cmd]) => cmd.includes("remove") || cmd.includes("clear"))).toBe(false);
  });

  it("retains credentials and emits a retryable SSE error for a transient refresh failure", async () => {
    const f = await setup();
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => {
      if (String(url).endsWith("/refresh")) throw new TypeError("Offline");
      return unauthorized();
    }));
    const events = [];
    for await (const event of f.adapter.streamChat(provider, request, new AbortController().signal)) events.push(event);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "upstream_unavailable", retryable: true });
    expect(f.entries["session:native_tokens"]).toBeDefined();
    expect(f.entries["direct_key:native-user:provider"]).toBe(directKey);
  });

  it("waits for every write in one operation and reports only that operation's failure", async () => {
    const f = nativeRuntime();
    const backend = new NativeCredentialBackend(f.runtime, true);
    const lastWrite = deferred<unknown>();
    const impl = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      const key = (args?.payload as { key: string }).key;
      if (key === "first") throw Error("first failed");
      if (key === "second") return lastWrite.promise;
      return impl(cmd, args);
    });
    const operation = backend.captureWrites(() => { backend.setItem("first", "a"); backend.setItem("second", "b"); });
    let settled = false;
    const outcome = operation.completion.catch(() => { settled = true; });
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledTimes(2));
    expect(settled).toBe(false);
    lastWrite.resolve(null); await outcome;
    expect(settled).toBe(true);
    await backend.captureWrites(() => backend.setItem("third", "c")).completion;
  });

  it("does not clear a later login when an old refresh fails after the generation changes", async () => {
    const f = await setup();
    const response = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => String(url).endsWith("/refresh") ? response.promise : unauthorized()));
    const stale = f.adapter.listProviders().catch((error: unknown) => error);
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/refresh"))).toBe(true));
    f.adapter.advanceSessionGeneration();
    await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(nativeTokens("new-login")));
    response.resolve(unauthorized()); await stale;
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-new-login");
  });

  it("explicit logout still clears credentials and keys durably", async () => {
    const f = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    await f.adapter.logout();
    expect(f.entries).toEqual({});
  });
});
