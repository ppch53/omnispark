import type { NativeIntent, Platform } from "@omnispark/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vault from "../lib/local-vault.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { useAppStore } from "../store/app-store.js";
import { deferred, nativeRuntime, nativeTokens } from "./native-fixture.js";

beforeEach(() => {
  vault.resetSecureCredentialBackendForTests(); nativeBridge.setTauriRuntimeForTests(null);
  nativeBridge.resetConsumedIntentDeduplication(); nativeBridge.clearInvocationLog();
  nativeBridge.setSimulatedEnvironment("main", "web");
  localStorage.clear(); sessionStorage.clear();
  useAppStore.setState({ toastMessage: null });
});
afterEach(async () => {
  await vault.flushSecureCredentialWrites().catch(() => undefined);
  nativeBridge.setTauriRuntimeForTests(null); vault.resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function boot(platform: Platform = "macos", label = "main") {
  const f = nativeRuntime(label, platform);
  nativeBridge.setTauriRuntimeForTests(f.runtime);
  const adapter = new RealBackendAdapter("https://app.example.com");
  vi.spyOn(adapter, "getMe").mockResolvedValue(null);
  await useAppStore.getState().boot(adapter);
  return { ...f, adapter };
}

describe("M3 native OAuth and boot", () => {
  it.each([
    ["macos", "loopback"], ["android", "app_link"], ["ios", "custom_scheme"],
  ] as const)("opens %s OAuth via native IPC with %s after PKCE persistence", async (platform, mode) => {
    const f = await boot(platform);
    const browserOpen = vi.spyOn(window, "open").mockReturnValue(null);
    const pkceWrite = deferred<void>();
    const implementation = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set") await pkceWrite.promise;
      return implementation(cmd, args);
    });
    const login = useAppStore.getState().startOAuthLogin("github", "invite-123");
    await vi.waitFor(() => expect(f.invoke.mock.calls.some(([cmd]) => cmd === "secure_store_set")).toBe(true));
    expect(f.invoke.mock.calls.some(([cmd]) => cmd === "open_oauth_url")).toBe(false);
    pkceWrite.resolve(undefined); await login;
    const open = f.invoke.mock.calls.find(([cmd]) => cmd === "open_oauth_url")!;
    const url = new URL((open[1]?.payload as { url: string }).url);
    expect(url.pathname).toBe("/api/auth/oauth/github/start");
    expect(url.searchParams.get("platform")).toBe(platform);
    expect(url.searchParams.get("appCallbackMode")).toBe(mode);
    expect(url.searchParams.get("loopbackPort")).toBe(platform === "macos" ? "49152" : null);
    expect(url.searchParams.get("inviteCode")).toBe("invite-123");
    const pkce = JSON.parse(f.entries["oauth_leg_a:pending"]!);
    expect(pkce.state).toBe(url.searchParams.get("state"));
    expect(pkce.codeVerifier).toHaveLength(48);
    expect(url.searchParams.has("codeVerifier")).toBe(false);
    expect(browserOpen).not.toHaveBeenCalled();
    expect(JSON.stringify(nativeBridge.getInvocationLog())).not.toContain(pkce.state);
    expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
  });

  it("falls back to custom_scheme when the macOS loopback command fails", async () => {
    const f = await boot();
    const implementation = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "start_oauth_loopback") throw new Error("No loopback listener");
      return implementation(cmd, args);
    });
    await useAppStore.getState().startOAuthLogin("google");
    const open = f.invoke.mock.calls.find(([cmd]) => cmd === "open_oauth_url")!;
    const url = new URL((open[1]?.payload as { url: string }).url);
    expect(url.searchParams.get("appCallbackMode")).toBe("custom_scheme");
    expect(url.searchParams.has("loopbackPort")).toBe(false);
  });

  it("keeps browser platform previews on window.open with memory-only PKCE", async () => {
    nativeBridge.setSimulatedEnvironment("main", "ios");
    const adapter = new RealBackendAdapter("https://app.example.com");
    vi.spyOn(adapter, "getMe").mockResolvedValue(null);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await useAppStore.getState().boot(adapter);
    await useAppStore.getState().startOAuthLogin("github");
    expect(open).toHaveBeenCalledWith(expect.stringContaining("appCallbackMode=custom_scheme"), "_blank", "noopener,noreferrer");
    expect(vault.hasPersistentSecureStorage()).toBe(false);
    expect(localStorage.length).toBe(0); expect(sessionStorage.length).toBe(0);
  });

  it("uses window.location.assign for Web OAuth without PKCE IPC", async () => {
    // jsdom Location is non-configurable: replace only the global window for this action.
    const adapter = new RealBackendAdapter("https://app.example.com");
    vi.spyOn(adapter, "getMe").mockResolvedValue(null);
    await useAppStore.getState().boot(adapter);
    const assign = vi.fn();
    vi.stubGlobal("window", { location: { assign } });
    await useAppStore.getState().startOAuthLogin("github");
    expect(assign).toHaveBeenCalledWith(expect.stringContaining("platform=web&redirect=web"));
    expect(nativeBridge.getInvocationLog().some(({ cmd }) => cmd.startsWith("secure_store"))).toBe(false);
  });

  it("denies native OAuth in the actual selection window even when the UI says main", async () => {
    const f = await boot("macos", "selection");
    useAppStore.setState({ launchMode: "main" });
    await useAppStore.getState().startOAuthLogin("github");
    expect(f.invoke.mock.calls.some(([cmd]) => ["secure_store_set", "start_oauth_loopback", "open_oauth_url"].includes(cmd))).toBe(false);
    expect(useAppStore.getState().toastMessage?.text).toContain("主窗口");
  });

  it("clears persisted PKCE and reports a safe message when opening the native browser fails", async () => {
    const f = await boot("ios");
    const implementation = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "open_oauth_url") throw new Error("secret browser URL details");
      return implementation(cmd, args);
    });
    await useAppStore.getState().startOAuthLogin("github");
    expect(f.entries["oauth_leg_a:pending"]).toBeUndefined();
    expect(useAppStore.getState().toastMessage?.text).toBe("无法启动 OAuth 登录，请重试");
  });

  it("hydrates restored PKCE before draining a cold-start callback, then removes it before exchange", async () => {
    const f = nativeRuntime();
    const state = "restored-state-123456";
    f.entries["oauth_leg_a:pending"] = JSON.stringify({
      provider: "github", state, codeVerifier: "v".repeat(48), platform: "macos",
      appCallbackMode: "loopback", createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    });
    const intent: NativeIntent = { id: "cold-start", kind: "oauth_callback", receivedAt: Date.now(), payload: { ok: true, state, code: "c".repeat(32) } };
    f.queue([intent]); nativeBridge.setTauriRuntimeForTests(f.runtime);
    const adapter = new RealBackendAdapter("https://app.example.com");
    const tokens = nativeTokens();
    const exchange = vi.spyOn(adapter, "exchangeAppOAuth").mockImplementation(async () => {
      expect(f.entries["oauth_leg_a:pending"]).toBeUndefined();
      return { mode: "native_bearer", ...tokens, tokens };
    });
    vi.spyOn(adapter, "getMe").mockResolvedValue(null);
    const complete = vi.spyOn(useAppStore.getState(), "completeAuthenticatedSession").mockResolvedValue(undefined);
    await useAppStore.getState().boot(adapter);
    expect(exchange).toHaveBeenCalledWith(expect.objectContaining({ codeVerifier: "v".repeat(48) }));
    expect(complete).toHaveBeenCalledTimes(1);
    const commands = f.invoke.mock.calls.map(([cmd]) => cmd);
    expect(commands.indexOf("secure_store_load")).toBeLessThan(commands.indexOf("take_pending_native_intents"));
  });

  it("leaves a usable native auth UI and skips HTTP/intent drain when vault hydration fails", async () => {
    const f = nativeRuntime("main", "ios");
    const implementation = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_load") throw new Error("OS unavailable");
      return implementation(cmd, args);
    });
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    const adapter = new RealBackendAdapter("https://app.example.com");
    const me = vi.spyOn(adapter, "getMe");
    await useAppStore.getState().boot(adapter);
    expect(me).not.toHaveBeenCalled();
    expect(f.invoke.mock.calls.some(([cmd]) => cmd === "take_pending_native_intents")).toBe(false);
    expect(useAppStore.getState()).toMatchObject({ booted: true, authLoading: false, user: null, capabilities: { platform: "ios" } });
    expect(useAppStore.getState().toastMessage?.text).toContain("安全存储");
  });

  it("does not persist/open a delayed OAuth attempt after logout", async () => {
    const f = await boot();
    vi.spyOn(f.adapter, "logout").mockResolvedValue(undefined);
    const loopback = deferred<{ port: number; redirectUri: string }>();
    const implementation = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => cmd === "start_oauth_loopback" ? loopback.promise : implementation(cmd, args));
    const login = useAppStore.getState().startOAuthLogin("github");
    await vi.waitFor(() => expect(f.invoke.mock.calls.some(([cmd]) => cmd === "start_oauth_loopback")).toBe(true));
    await useAppStore.getState().logoutAndPurge();
    loopback.resolve({ port: 49152, redirectUri: "http://127.0.0.1:49152/auth/callback" });
    await login;
    expect(f.entries["oauth_leg_a:pending"]).toBeUndefined();
    expect(f.invoke.mock.calls.some(([cmd]) => cmd === "open_oauth_url")).toBe(false);
  });
});
