import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_SELECTION_PRESETS, type NativeIntent } from "@omnispark/shared";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AndroidProcessTextSheet } from "../components/selection/AndroidProcessTextSheet.js";
import { MacSelectionPanel } from "../components/selection/MacSelectionPanel.js";
import { resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { useAppStore } from "../store/app-store.js";
import { deferred, nativeTokens } from "./native-fixture.js";
import { polishRuntime, toolbarEvent } from "./native-polish-fixture.js";

beforeEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  nativeBridge.resetConsumedIntentDeduplication(); localStorage.clear(); sessionStorage.clear();
  useAppStore.setState({ toastMessage: null, booted: false, authLoading: true, activeAndroidProcessText: null });
});
afterEach(async () => {
  cleanup();
  await useAppStore.getState().logoutAndPurge();
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("N1 selection session reuse", () => {
  it("reloads a same-identity token without HTTP, session replacement, or disabling a warm toolbar", async () => {
    const f = polishRuntime();
    await useAppStore.getState().boot(f.adapter);
    render(<MacSelectionPanel />);
    f.requests.length = 0;
    const generation = f.adapter.getSessionGeneration();
    const load = deferred<unknown>();
    f.invoke.mockImplementationOnce(() => load.promise);
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens("rotated"));
    act(() => f.emit("native://selection-toolbar-show", toolbarEvent));
    expect(screen.getByTestId("mac-preset-translate")).not.toBeDisabled();
    await act(async () => {
      load.resolve({ entries: { ...f.entries } });
      await useAppStore.getState().refreshSelectionSession();
    });
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe("access-rotated");
    expect(f.adapter.getSessionGeneration()).toBe(generation);
    expect(f.requests).toEqual([]);

    const loads = f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load").length;
    await act(async () => {
      fireEvent.click(screen.getByTestId("mac-preset-translate"));
      await vi.waitFor(() => {
        expect(f.proxyCalls()).toBe(1);
        expect(useAppStore.getState().streamingConversationId).toBeNull();
      });
    });
    expect(f.invoke.mock.calls.filter(([cmd]) => cmd === "secure_store_load")).toHaveLength(loads + 1);
    expect(f.requests.filter(r => ["/api/auth/me", "/api/providers", "/api/sync/pull"].includes(r.path))).toEqual([]);
    const stream = f.requests.find(r => r.path === "/api/proxy/chat/completions")!;
    expect(new Headers(stream.init?.headers).get("Authorization")).toBe("Bearer access-rotated");
  });

  it("does not abort an earlier HTTP sync push when the next selection is shown", async () => {
    const push = deferred<void>();
    const f = polishRuntime("selection", { pushGate: push.promise });
    await useAppStore.getState().boot(f.adapter);
    const run = useAppStore.getState().runSelectionStream({
      text: "first", preset: DEFAULT_SELECTION_PRESETS[0]!, sourcePlatform: "macos", sourceApp: "Safari",
    });
    await vi.waitFor(() => expect(f.requests.some(r => r.path === "/api/sync/push")).toBe(true));
    const signal = f.requests.find(r => r.path === "/api/sync/push")!.init!.signal!;
    f.emit("native://selection-toolbar-show", toolbarEvent);
    await useAppStore.getState().refreshSelectionSession();
    const aborted = signal.aborted;
    push.resolve();
    await run;
    expect(aborted).toBe(false);
    expect(useAppStore.getState().sync.pendingBatches).toEqual([]);
  });

  it("asks for main-window login refresh after the one permitted Keychain reload still gets 401", async () => {
    const f = polishRuntime();
    await useAppStore.getState().boot(f.adapter);
    const fetchMock = vi.fn(async () => Response.json({ error: { code: "unauthorized", message: "Expired" } }, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(f.adapter.listProviders()).rejects.toThrow("请回到主窗口刷新登录状态");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(f.invoke.mock.calls.some(([cmd]) => cmd === "secure_store_set")).toBe(false);
    vi.stubGlobal("fetch", f.fetchMock);
  });

  it("rebuilds an uninitialized provider cache instead of treating it as a warm session", async () => {
    const f = polishRuntime();
    await useAppStore.getState().boot(f.adapter);
    f.requests.length = 0;
    useAppStore.setState({ providersReady: false });
    await useAppStore.getState().refreshSelectionSession();
    expect(f.requests.map(r => r.path)).toContain("/api/auth/me");
    expect(f.requests.map(r => r.path)).toContain("/api/providers");
    expect(f.requests.map(r => r.path)).toContain("/api/sync/pull");
    expect(useAppStore.getState().providersReady).toBe(true);
  });

  it("still aborts old-owner HTTP work and discards its result on an account/device switch", async () => {
    const push = deferred<void>();
    const f = polishRuntime("selection", { pushGate: push.promise });
    await useAppStore.getState().boot(f.adapter);
    const run = useAppStore.getState().runSelectionStream({
      text: "old owner", preset: DEFAULT_SELECTION_PRESETS[0]!, sourcePlatform: "macos", sourceApp: "Safari",
    });
    await vi.waitFor(() => expect(f.requests.some(r => r.path === "/api/sync/push")).toBe(true));
    const signal = f.requests.find(r => r.path === "/api/sync/push")!.init!.signal!;
    const next = { ...nativeTokens("new-owner"), user: { ...nativeTokens().user, id: "user-b" }, deviceId: "device-b" };
    f.entries["session:native_tokens"] = JSON.stringify(next);
    await useAppStore.getState().refreshSelectionSession();
    push.resolve();
    await run;
    expect(signal.aborted).toBe(true);
    expect(useAppStore.getState().user?.id).toBe("user-b");
    expect(useAppStore.getState().deviceId).toBe("device-b");
    expect(Object.values(useAppStore.getState().sync.conversations)).toEqual([]);
  });
});

const processTextIntent: NativeIntent = {
  id: "process-text-1", receivedAt: 1, kind: "android_process_text",
  payload: { text: "hello world", truncated: false, presetId: "translate", readOnly: false, sourcePackage: "com.example.notes" },
};

describe("N2 PROCESS_TEXT startup", () => {
  it("waits for first provider load, then auto-runs once per intent across readiness changes and remounts", async () => {
    const providers = deferred<void>();
    const f = polishRuntime("main", { providersGate: providers.promise });
    f.queue([processTextIntent]);
    const boot = useAppStore.getState().boot(f.adapter);
    await vi.waitFor(() => expect(useAppStore.getState().user).not.toBeNull());
    const view = render(<React.StrictMode><AndroidProcessTextSheet /></React.StrictMode>);
    expect(f.proxyCalls()).toBe(0);
    expect(useAppStore.getState().toastMessage).toBeNull();
    await act(async () => { providers.resolve(); await boot; });
    await vi.waitFor(() => expect(f.proxyCalls()).toBe(1));
    await act(async () => { await useAppStore.getState().refreshProviders(); });
    act(() => useAppStore.setState({ providersReady: false }));
    act(() => useAppStore.setState({ providersReady: true }));
    view.unmount();
    render(<AndroidProcessTextSheet />);
    await act(async () => { await Promise.resolve(); });
    expect(f.proxyCalls()).toBe(1);
    expect(useAppStore.getState().toastMessage?.text ?? "").not.toContain("暂无可用模型渠道");

    f.queue([{ ...processTextIntent, id: "process-text-2" }]);
    await act(async () => { f.emit("native://intent-queued", {}); });
    await vi.waitFor(() => expect(f.proxyCalls()).toBe(2));
  });

  it("auto-runs an intent arriving after providers are ready and rejects duplicate queued ids", async () => {
    const f = polishRuntime("main");
    await useAppStore.getState().boot(f.adapter);
    render(<AndroidProcessTextSheet />);
    f.queue([processTextIntent, processTextIntent]);
    await act(async () => { f.emit("native://intent-queued", {}); });
    await vi.waitFor(() => expect(f.proxyCalls()).toBe(1));
    f.queue([processTextIntent]);
    await act(async () => { f.emit("native://intent-queued", {}); });
    expect(f.proxyCalls()).toBe(1);
    await act(async () => { await useAppStore.getState().logoutAndPurge(); });
    expect(useAppStore.getState().providersReady).toBe(false);
  });
});
