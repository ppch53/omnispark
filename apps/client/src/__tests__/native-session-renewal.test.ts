import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSecureCredentialWrites, resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { startNativeSessionRenewal } from "../services/native-session-renewal.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { OmniSparkHttpError } from "../services/types.js";
import { deferred, nativeRuntime, nativeTokens } from "./native-fixture.js";

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  resetSecureCredentialBackendForTests(); nativeBridge.setTauriRuntimeForTests(null);
  vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
});
afterEach(() => {
  stop?.(); stop = undefined;
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function setup(label = "main") {
  const f = nativeRuntime(label);
  f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  await nativeBridge.initializeSecureCredentialStorage();
  const refresh = vi.fn(async () => {
    const tokens = nativeTokens("renewed");
    await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(tokens));
    return { mode: "native_bearer" as const, ...tokens, tokens };
  });
  return { ...f, refresh };
}

describe("PR7 P1-2 main-window proactive renewal", () => {
  it("renews two minutes before expiry without any main-window interaction and persists the pair", async () => {
    const f = await setup();
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(13 * 60_000 - 1);
    expect(f.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.entries["session:native_tokens"]!).accessToken).toBe("access-renewed");
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(2);
  });

  it.each(["focus", "pageshow", "visibilitychange", "heartbeat"])("checks expiration after sleep/clock jump on %s", async (event) => {
    const f = await setup();
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    vi.setSystemTime(Date.now() + 20 * 60_000);
    if (event === "heartbeat") await vi.advanceTimersByTimeAsync(60_000);
    else {
      if (event === "visibilitychange") {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        document.dispatchEvent(new Event(event));
      } else window.dispatchEvent(new Event(event));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it("coalesces focus, visibility and timers while a refresh is pending", async () => {
    const f = await setup();
    sessionStorageVault.setNativeTokens({ ...nativeTokens(), expiresAt: Date.now() + 60_000 });
    const pending = deferred<Awaited<ReturnType<typeof f.refresh>>>();
    f.refresh.mockImplementationOnce(() => pending.promise);
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    pending.resolve({ mode: "native_bearer", ...nativeTokens(), tokens: nativeTokens() });
    await vi.advanceTimersByTimeAsync(0);
  });

  it("backs off a transient failure and leaves the session/keys intact until a retry succeeds", async () => {
    const f = await setup();
    sessionStorageVault.setNativeTokens({ ...nativeTokens(), expiresAt: Date.now() + 60_000 });
    f.refresh.mockRejectedValueOnce(new TypeError("Offline"));
    const expired = vi.fn();
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => true, onExpired: expired });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(sessionStorageVault.getNativeTokens()).not.toBeNull();
    expect(expired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.refresh).toHaveBeenCalledTimes(2);
  });

  it("uses refresh_token_reused to purge the revoked device's keys and stop renewal", async () => {
    const f = await setup();
    f.entries["direct_key:user:provider"] = "retained-key";
    await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens({ ...nativeTokens(), expiresAt: Date.now() + 60_000 }));
    const fetchMock = vi.fn(async () => Response.json({ error: { code: "refresh_token_reused", message: "Login required", retryable: false } }, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const expired = vi.fn();
    stop = startNativeSessionRenewal(new RealBackendAdapter("https://app.example.com"), { isCurrent: () => true, onExpired: expired });
    await vi.advanceTimersByTimeAsync(0);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.entries["direct_key:user:provider"]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries persisting the newest rotated tokens after 30s, without another refresh request", async () => {
    const f = await setup();
    await flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens({ ...nativeTokens(), expiresAt: Date.now() + 60_000 }));
    const invoke = f.invoke.getMockImplementation()!;
    let failures = 2;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set" && failures-- > 0) throw Error("Keychain locked");
      return invoke(cmd, args);
    });
    const fetchMock = vi.fn(async () => Response.json(nativeTokens("rotated")));
    vi.stubGlobal("fetch", fetchMock);
    stop = startNativeSessionRenewal(new RealBackendAdapter("https://app.example.com"), { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionStorageVault.getNativeTokens()?.refreshToken).toBe("refresh-token-rotated");
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-old");
    const writes = f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_set").length;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_set")).toHaveLength(writes);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_set")).toHaveLength(writes + 1);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-old");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-rotated");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["selection", "unknown"])("never renews in native window %s", async (label) => {
    const f = await setup(label);
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it("keeps an idle main session ready for a separate selection WebView without forcing its reload to wait for a rotation", async () => {
    const f = await setup();
    const main = new RealBackendAdapter("https://app.example.com");
    vi.resetModules();
    const selectionBridge = (await import("../services/tauri-bridge.js")).nativeBridge;
    const SelectionAdapter = (await import("../services/real-adapter.js")).RealBackendAdapter;
    selectionBridge.setTauriRuntimeForTests({ ...f.runtime, getWindowLabel: () => "selection" });
    await selectionBridge.initializeSecureCredentialStorage();
    const selection = new SelectionAdapter("https://app.example.com");
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/api/auth/refresh")) return Response.json(nativeTokens("renewed"));
      return new Headers(init?.headers).get("Authorization") === "Bearer access-renewed"
        ? Response.json({ providers: [] })
        : Response.json({ error: { code: "unauthorized", message: "Expired", retryable: false } }, { status: 401 });
    });
    vi.stubGlobal("fetch", fetchMock);
    stop = startNativeSessionRenewal(main, { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/refresh"))).toHaveLength(1);
    await expect(selection.listProviders()).resolves.toEqual({ providers: [] });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/auth/refresh"))).toHaveLength(1);
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_set")).toHaveLength(1);
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load")).toHaveLength(3);
  });

  it("disposes listeners/timers and ignores an old refresh completion after logout/account switch", async () => {
    const f = await setup();
    sessionStorageVault.setNativeTokens({ ...nativeTokens(), expiresAt: Date.now() });
    const pending = deferred<Awaited<ReturnType<typeof f.refresh>>>();
    f.refresh.mockImplementationOnce(() => pending.promise);
    let current = true;
    const expired = vi.fn();
    stop = startNativeSessionRenewal({ refreshSession: f.refresh }, { isCurrent: () => current, onExpired: expired });
    current = false; stop();
    pending.reject(new OmniSparkHttpError(401, { code: "unauthorized", message: "Old session", retryable: false }));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
