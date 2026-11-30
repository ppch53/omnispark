import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSecureCredentialWrites, resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { startNativeSessionRenewal } from "../services/native-session-renewal.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { deferred, nativeRuntime, nativeTokens } from "./native-fixture.js";

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
});
afterEach(() => {
  stop?.(); stop = undefined;
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});
async function setup() {
  const f = nativeRuntime("main");
  f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
  nativeBridge.setTauriRuntimeForTests(f.runtime); await nativeBridge.initializeSecureCredentialStorage();
  return f;
}

describe("PR9 B/C credential-owned pending token writes", () => {
  it("loads an existing pending marker on renewal startup and never reloads the consumed OS token over memory", async () => {
    const f = await setup();
    f.invoke.mockRejectedValueOnce(Error("locked"));
    await expect(flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(nativeTokens("rotated")))).rejects.toThrow();
    await nativeBridge.reloadSecureCredentials();
    expect(sessionStorageVault.getNativeTokens()?.refreshToken).toBe("refresh-token-rotated");
    await vi.advanceTimersByTimeAsync(20_000);
    const refresh = vi.fn();
    stop = startNativeSessionRenewal({ refreshSession: refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-old");
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-rotated");
    expect(refresh).not.toHaveBeenCalled();
    expect(sessionStorageVault.getPendingNativeTokenWriteRetryAt()).toBeNull();
  });

  it("persists the newest memory pair and uses that write's backoff after another caller replaces it", async () => {
    const f = await setup();
    const refresh = vi.fn();
    stop = startNativeSessionRenewal({ refreshSession: refresh }, { isCurrent: () => true, onExpired: vi.fn() });
    f.invoke.mockRejectedValueOnce(Error("locked"));
    await expect(flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(nativeTokens("first")))).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    f.invoke.mockRejectedValueOnce(Error("locked again"));
    await expect(flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(nativeTokens("latest")))).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-old");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(JSON.parse(f.entries["session:native_tokens"]!).refreshToken).toBe("refresh-token-latest");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not recreate a pending token write when its old failure arrives after logout", async () => {
    const f = await setup();
    const write = deferred<unknown>();
    f.invoke.mockImplementationOnce(() => write.promise);
    const oldWrite = flushSecureCredentialWrites(() => sessionStorageVault.setNativeTokens(nativeTokens("old-owner")));
    const logout = flushSecureCredentialWrites(() => sessionStorageVault.purgeAllSessionData());
    write.reject(Error("late failure"));
    await expect(oldWrite).rejects.toThrow();
    await logout;
    expect(sessionStorageVault.getPendingNativeTokenWriteRetryAt()).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    await sessionStorageVault.retryPendingNativeTokenWrite();
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.entries["session:native_tokens"]).toBeUndefined();
  });
});
