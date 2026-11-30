import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { DEFAULT_SELECTION_PRESETS, UserPreferencesSchema } from "@omnispark/shared";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MacSelectionPanel } from "../components/selection/MacSelectionPanel.js";
import { resetSecureCredentialBackendForTests } from "../lib/local-vault.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { OmniSparkHttpError } from "../services/types.js";
import { useAppStore } from "../store/app-store.js";
import { deferred } from "./native-fixture.js";
import { polishProvider, polishRuntime, toolbarEvent } from "./native-polish-fixture.js";

beforeEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  localStorage.clear(); sessionStorage.clear();
  useAppStore.setState({ toastMessage: null });
});
afterEach(async () => {
  cleanup();
  await useAppStore.getState().logoutAndPurge();
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("PR9 A: nonblocking selection data freshness", () => {
  it("refreshes providers and presets after 30s without blocking the toolbar or first stream", async () => {
    let clock = Date.parse("2026-11-30T10:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const f = polishRuntime();
    const base = f.fetchMock.getMockImplementation()!;
    const providers = deferred<void>();
    const pull = deferred<void>();
    let update = false;
    f.fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const response = await base(input, init);
      if (!update) return response;
      if (url.pathname === "/api/providers") {
        await providers.promise;
        return Response.json({ providers: [{ ...polishProvider, name: "Updated Proxy" }] });
      }
      if (url.pathname === "/api/sync/pull") {
        await pull.promise;
        return Response.json({ ...await response.json(), preferences: UserPreferencesSchema.parse({
          version: 1, updatedAt: clock,
          selectionPresets: DEFAULT_SELECTION_PRESETS.map(p => p.id === "translate" ? { ...p, label: "新版翻译" } : p),
        }) });
      }
      return response;
    });
    await useAppStore.getState().boot(f.adapter);
    render(<MacSelectionPanel />);
    const generation = f.adapter.getSessionGeneration();
    f.requests.length = 0;
    update = true;
    clock += 30_000;
    await act(async () => { f.emit("native://selection-toolbar-show", toolbarEvent); await useAppStore.getState().refreshSelectionSession(); });
    await vi.waitFor(() => {
      expect(f.requests.filter(r => r.path === "/api/providers")).toHaveLength(1);
      expect(f.requests.filter(r => r.path === "/api/sync/pull")).toHaveLength(1);
    });
    expect(screen.getByTestId("mac-preset-translate")).not.toBeDisabled();
    expect(f.adapter.getSessionGeneration()).toBe(generation);
    await act(async () => {
      fireEvent.click(screen.getByTestId("mac-preset-translate"));
      await vi.waitFor(() => expect(f.proxyCalls()).toBe(1));
      providers.resolve(); pull.resolve();
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState().providers[0]?.name).toBe("Updated Proxy");
      expect(useAppStore.getState().sync.preferences?.selectionPresets[0]?.label).toBe("新版翻译");
    });
    clock += 29_999;
    await act(async () => { f.emit("native://selection-toolbar-show", toolbarEvent); await useAppStore.getState().refreshSelectionSession(); });
    expect(f.requests.filter(r => r.path === "/api/providers")).toHaveLength(1);
    clock += 1;
    await act(async () => { f.emit("native://selection-toolbar-show", toolbarEvent); await useAppStore.getState().refreshSelectionSession(); });
    await vi.waitFor(() => expect(f.requests.filter(r => r.path === "/api/providers")).toHaveLength(2));
    expect(f.requests.filter(r => r.path === "/api/auth/me")).toHaveLength(0);
    expect(f.adapter.getSessionGeneration()).toBe(generation);
  });

  it("synchronously refreshes a missing target provider even when another provider is cached", async () => {
    const f = polishRuntime();
    const base = f.fetchMock.getMockImplementation()!;
    let added = false;
    let providerLoads = 0;
    f.fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/providers") {
        providerLoads += 1;
        return Response.json({ providers: [added ? { ...polishProvider, id: "new-proxy" } : polishProvider] });
      }
      const response = await base(input, init);
      if (url.pathname === "/api/sync/pull") return Response.json({ ...await response.json(), preferences: UserPreferencesSchema.parse({
        version: 1, updatedAt: Date.now(), defaultSelectionProviderId: "new-proxy",
      }) });
      return response;
    });
    await useAppStore.getState().boot(f.adapter);
    added = true;
    const result = await useAppStore.getState().runSelectionStream({
      text: "hello", preset: DEFAULT_SELECTION_PRESETS[0]!, sourcePlatform: "macos", sourceApp: "Safari",
    });
    expect(result?.replyMarkdown).toBe("answer");
    expect(providerLoads).toBe(2);
    const stream = f.requests.find(r => r.path === "/api/proxy/chat/completions")!;
    expect(JSON.parse(stream.init!.body as string).providerId).toBe("new-proxy");
  });
});

describe("PR9 selection error redaction", () => {
  const generic = "无法同步主窗口登录状态，请稍后重试";
  it.each([
    [new TypeError("Load failed https://private.invalid/?token=secret"), generic],
    [new Error("Request failed with HTTP 503"), generic],
    [new OmniSparkHttpError(500, { code: "internal", message: "private upstream secret" }), generic],
    [new OmniSparkHttpError(401, { code: "main_window_refresh_required", message: "untrusted message secret" }), "请回到主窗口刷新登录状态"],
    [new Error("无法读取系统安全存储，请回到主窗口重试"), "无法读取系统安全存储，请回到主窗口重试"],
  ])("only displays trusted Chinese messages in toolbar and preset errors (%s)", async (error, expected) => {
    const f = polishRuntime();
    await useAppStore.getState().boot(f.adapter);
    vi.spyOn(useAppStore.getState(), "refreshSelectionSession").mockRejectedValue(error);
    render(<MacSelectionPanel />);
    await act(async () => { f.emit("native://selection-toolbar-show", toolbarEvent); });
    expect(useAppStore.getState().toastMessage?.text).toBe(expected);
    act(() => useAppStore.getState().clearToast());
    await act(async () => { fireEvent.click(screen.getByTestId("mac-preset-translate")); });
    expect(useAppStore.getState().toastMessage?.text).toBe(expected);
    expect(screen.queryByText(/private\.invalid|Load failed|HTTP 503|secret/)).toBeNull();
  });

  it("silently ignores passive 30s background refresh network errors without showing an unprompted toast", async () => {
    let clock = Date.parse("2026-11-30T10:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const f = polishRuntime();
    const base = f.fetchMock.getMockImplementation()!;
    let offline = false;
    f.fetchMock.mockImplementation(async (input, init) => {
      if (!offline) return base(input, init);
      f.requests.push({ path: new URL(String(input)).pathname, init });
      throw new TypeError("Load failed");
    });
    await useAppStore.getState().boot(f.adapter);
    render(<MacSelectionPanel />);

    offline = true;
    f.requests.length = 0;
    clock += 30_000;
    await act(async () => {
      f.emit("native://selection-toolbar-show", toolbarEvent);
      await useAppStore.getState().refreshSelectionSession();
    });
    await vi.waitFor(() => {
      expect(f.requests.some((r) => r.path === "/api/providers")).toBe(true);
    });
    await act(async () => { await Promise.resolve(); });
    expect(useAppStore.getState().toastMessage).toBeNull();
    expect(screen.getByTestId("mac-preset-translate")).not.toBeDisabled();
  });

  it("still surfaces main_window_refresh_required from 30s background refresh", async () => {
    let clock = Date.parse("2026-11-30T10:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const f = polishRuntime();
    const base = f.fetchMock.getMockImplementation()!;
    let expired = false;
    f.fetchMock.mockImplementation(async (input, init) => {
      if (!expired) return base(input, init);
      f.requests.push({ path: new URL(String(input)).pathname, init });
      return Response.json({ error: { code: "unauthorized", message: "Expired" } }, { status: 401 });
    });
    await useAppStore.getState().boot(f.adapter);
    render(<MacSelectionPanel />);

    expired = true;
    f.requests.length = 0;
    clock += 30_000;
    await act(async () => {
      f.emit("native://selection-toolbar-show", toolbarEvent);
      await useAppStore.getState().refreshSelectionSession();
    });
    await vi.waitFor(() => {
      expect(useAppStore.getState().toastMessage?.text).toBe("请回到主窗口刷新登录状态");
    });
  });
});
