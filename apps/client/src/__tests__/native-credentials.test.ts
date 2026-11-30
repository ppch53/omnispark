import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  flushSecureCredentialWrites, hasPersistentSecureStorage, legAOAuthVault,
  localDirectKeyVault, resetSecureCredentialBackendForTests, sessionStorageVault,
} from "../lib/local-vault.js";
import { NativeCredentialBackend } from "../lib/native-credential-backend.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { deferred, nativeRuntime, nativeTokens } from "./native-fixture.js";

beforeEach(() => {
  resetSecureCredentialBackendForTests();
  nativeBridge.setTauriRuntimeForTests(null);
  nativeBridge.clearInvocationLog();
  localStorage.clear(); sessionStorage.clear();
});
afterEach(() => {
  resetSecureCredentialBackendForTests();
  nativeBridge.setTauriRuntimeForTests(null);
  vi.restoreAllMocks();
});

describe("M3 native credential cache", () => {
  it("hydrates once and writes through in order using exact IPC payloads, without logging secrets", async () => {
    const f = nativeRuntime();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    await Promise.all([nativeBridge.initializeSecureCredentialStorage(), nativeBridge.initializeSecureCredentialStorage()]);
    await nativeBridge.initializeSecureCredentialStorage();
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load")).toHaveLength(1);
    expect(hasPersistentSecureStorage()).toBe(true);
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe("access-old");
    localDirectKeyVault.setKey("user-1", "provider_1", "secret-api-key", "https://api.openai.com");
    localDirectKeyVault.removeKey("user-1", "provider_1");
    sessionStorageVault.setNativeTokens(null);
    await flushSecureCredentialWrites();
    const writes = f.invoke.mock.calls.filter(([cmd]) => cmd !== "secure_store_load");
    expect(writes.map(([cmd]) => cmd)).toEqual(["secure_store_set", "secure_store_remove", "secure_store_remove"]);
    expect(writes[0]?.[1]).toEqual({ payload: { key: "direct_key:user-1:provider_1", value: JSON.stringify({ apiKey: "secret-api-key", confirmedOrigin: "https://api.openai.com" }) } });
    expect(f.entries).toEqual({});
    expect(JSON.stringify(nativeBridge.getInvocationLog())).not.toContain("secret-api-key");
    expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
  });

  it("keeps selection hydration/reload read only, including local logout/prefix invalidation", async () => {
    const f = nativeRuntime("selection");
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    await nativeBridge.initializeSecureCredentialStorage();
    expect(() => sessionStorageVault.setNativeTokens(nativeTokens("illegal"))).toThrow(/主窗口/);
    sessionStorageVault.purgeAllSessionData();
    await flushSecureCredentialWrites();
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.entries["session:native_tokens"]).toBeDefined();
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("new"));
    await nativeBridge.reloadSecureCredentials();
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe("access-new");
    expect(f.invoke.mock.calls.every(([cmd]) => cmd === "secure_store_load")).toBe(true);
  });

  it.each(["", "space key", "path/key", "中文", "a".repeat(257)])("rejects invalid native key %j before IPC", (key) => {
    const f = nativeRuntime();
    const backend = new NativeCredentialBackend(f.runtime, true);
    expect(() => backend.setItem(key, "value")).toThrow(/键名/);
    expect(() => backend.removeItem(key)).toThrow(/键名/);
    expect(() => backend.clearPrefix(key)).toThrow(/键名/);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("checks UTF-8 bytes and entry quota, allows exact boundaries and valid prefixes", async () => {
    const f = nativeRuntime();
    const backend = new NativeCredentialBackend(f.runtime, true);
    backend.setItem("a".repeat(256), "a".repeat(65536));
    expect(() => backend.setItem("too-large", "界".repeat(21846))).toThrow(/大小/);
    for (let i = 1; i < 256; i++) backend.setItem(`valid._:-${i}`, "v");
    expect(() => backend.setItem("overflow", "v")).toThrow(/上限/);
    backend.setItem("valid._:-1", "updated");
    backend.clearPrefix("valid._:");
    await backend.flush();
    expect(Object.keys(f.entries)).toEqual(["a".repeat(256)]);
    expect(f.invoke.mock.calls.at(-1)).toEqual(["secure_store_clear_prefix", { payload: { prefix: "valid._:" } }]);
  });

  it("does not resurrect a pending hydration snapshot after logout", async () => {
    const load = deferred<unknown>();
    const f = nativeRuntime();
    f.invoke.mockImplementationOnce(() => load.promise);
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    const boot = nativeBridge.initializeSecureCredentialStorage();
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith("secure_store_load"));
    sessionStorageVault.purgeAllSessionData();
    load.resolve({ entries: { "session:native_tokens": JSON.stringify(nativeTokens()) } });
    await boot; await flushSecureCredentialWrites();
    expect(sessionStorageVault.getNativeTokens()).toBeNull();
    expect(f.invoke.mock.calls.some(([cmd]) => cmd === "secure_store_clear_prefix")).toBe(true);
  });

  it.each([
    { entries: { "bad/key": "value" } },
    { entries: { valid: 123 } },
    { entries: { valid: "界".repeat(21846) } },
    { entries: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`key-${i}`, "v"])) },
  ])("rejects malformed/oversized OS snapshots atomically", async (snapshot) => {
    const f = nativeRuntime();
    f.invoke.mockResolvedValue(snapshot);
    const backend = new NativeCredentialBackend(f.runtime, true);
    await expect(backend.hydrate()).rejects.toThrow("无法读取系统安全存储");
    expect(backend.getItem("valid")).toBeNull();
  });

  it("surfaces sanitized write errors, recovers the queue, and retries failed hydration", async () => {
    const f = nativeRuntime();
    const backend = new NativeCredentialBackend(f.runtime, true);
    f.invoke.mockRejectedValueOnce(new Error("secret-api-key OS details"));
    await expect(backend.hydrate()).rejects.toThrow("无法读取系统安全存储");
    await backend.hydrate();
    f.invoke.mockRejectedValueOnce(new Error("secret-api-key"));
    backend.setItem("valid", "secret-api-key");
    await expect(backend.flush()).rejects.toThrow("系统安全存储写入失败，请在主窗口重试");
    backend.removeItem("valid");
    await backend.flush();
    expect(f.entries).toEqual({});
  });

  it("keeps Web secrets in memory and performs no native IPC", async () => {
    await nativeBridge.initializeSecureCredentialStorage();
    expect(hasPersistentSecureStorage()).toBe(false);
    sessionStorageVault.setNativeTokens(nativeTokens());
    localDirectKeyVault.setKey("user-1", "provider-1", "web-secret", "https://api.openai.com");
    legAOAuthVault.save({ provider: "github", state: "state", codeVerifier: "verifier", platform: "macos", appCallbackMode: "custom_scheme" });
    await flushSecureCredentialWrites();
    expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
    expect(nativeBridge.getInvocationLog()).toHaveLength(0);
  });
});
