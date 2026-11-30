// Regression scenarios adapted from Claude's PR9 rev 3 review attachment; strengthened C to assert recovery.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AuthTokenResponse, OwnProviderView } from "@omnispark/shared";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MacSelectionPanel } from "../components/selection/MacSelectionPanel.js";
import { flushSecureCredentialWrites, resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { startNativeSessionRenewal } from "../services/native-session-renewal.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { useAppStore } from "../store/app-store.js";
import { nativeRuntime, nativeTokens } from "./native-fixture.js";

const provider: OwnProviderView = {
  id: "proxy", name: "Proxy", kind: "openai_compatible", routeMode: "vps_proxy", isShared: false,
  baseUrl: null, hasApiKey: true, apiKeyHint: null, sharedWithMembers: false, sharedModelIds: [], updatedAt: 1,
  models: [{ id: "model", label: "Model", supportsVision: false, supportsReasoning: false, supportsNativeWebSearch: false }],
};
const toolbarEvent = {
  selectionId: "selection-1", text: "hello", truncated: false,
  anchorRect: { x: 20, y: 20, width: 40, height: 20 },
  monitor: { scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
  placement: "below", sourceApp: "com.apple.Safari", sourceAppName: "Safari", selectionMethod: "ax",
};
const DIRECT_KEY = "direct_key:native-user:provider";

function bearer(init?: RequestInit) { return new Headers(init?.headers).get("Authorization"); }
function syncPull(url: URL) {
  return Response.json({
    mode: url.searchParams.get("mode"), syncEpoch: "epoch", snapshotCursor: url.searchParams.get("mode") === "full" ? 0 : null,
    nextCursor: 0, minValidCursor: 0, resetRequired: false, hasMore: false, serverTime: Date.now(),
    conversations: [], messages: [], preferences: null,
  });
}
function syncPush(init?: RequestInit) {
  const req = JSON.parse(init!.body as string);
  return Response.json({ syncEpoch: "epoch", latestCursor: 0, serverTime: Date.now(),
    acceptedConversationIds: req.conversations.map((c: { id: string }) => c.id),
    acceptedMessageIds: req.messages.map((m: { id: string }) => m.id), acceptedPreferences: false, rejected: [] });
}

beforeEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  nativeBridge.resetConsumedIntentDeduplication(); localStorage.clear(); sessionStorage.clear();
  useAppStore.setState({ toastMessage: null, booted: false, authLoading: true, activeAndroidProcessText: null });
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await useAppStore.getState().logoutAndPurge().catch(() => undefined);
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("PR9 review A: selection provider freshness (macOS)", () => {
  it("a provider added in main after the selection window warmed up is usable from the selection panel", async () => {
    const f = nativeRuntime("selection", "macos");
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    const baseInvoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (cmd, args) => cmd === "expand_selection_window"
      ? { placement: "below", frame: { x: 0, y: 0, width: 440, height: 290 } } : baseInvoke(cmd, args));
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    const serverProviders: OwnProviderView[] = [];
    const paths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname === "/api/auth/me") return Response.json(JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse);
      if (url.pathname === "/api/providers") return Response.json({ providers: [...serverProviders] });
      if (url.pathname === "/api/sync/pull") return syncPull(url);
      if (url.pathname === "/api/sync/push") return syncPush(init);
      if (url.pathname === "/api/proxy/chat/completions") return new Response(
        'data: {"type":"delta","text":"answer"}\n\ndata: {"type":"done","finishReason":"stop"}\n\n');
      throw Error(`Unexpected request ${url.pathname}`);
    }));
    const adapter = new RealBackendAdapter("https://app.example.com");
    vi.spyOn(adapter, "connectRealtime").mockReturnValue({ sendAck: () => undefined, disconnect: () => undefined });

    // New user: logged in on main, has not configured a provider yet; selects text once (warm-up).
    await useAppStore.getState().boot(adapter);
    render(<MacSelectionPanel />);
    await act(async () => {
      f.emit("native://selection-toolbar-show", toolbarEvent);
      await useAppStore.getState().refreshSelectionSession();
    });
    const warmProviders = useAppStore.getState().providers.length;

    // Main window now adds the first provider. The selection window has no WebSocket.
    serverProviders.push(provider);
    paths.length = 0;
    await act(async () => {
      f.emit("native://selection-toolbar-show", { ...toolbarEvent, selectionId: "selection-2" });
      await useAppStore.getState().refreshSelectionSession();
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("mac-preset-translate"));
      await vi.waitFor(() => expect(paths.includes("/api/proxy/chat/completions") || useAppStore.getState().toastMessage !== null).toBe(true));
    });
    const proxyCalls = paths.filter((p) => p === "/api/proxy/chat/completions").length;
    console.log(`[A] warmProviders=${warmProviders} afterAddProviders=${useAppStore.getState().providers.length} proxyCalls=${proxyCalls} ` +
      `toast=${JSON.stringify(useAppStore.getState().toastMessage)} requests=${paths.join(",")}`);
    expect(proxyCalls).toBe(1);
  });
});

describe("PR9 review B/C: rotation persisted by a non-renewal path", () => {
  it("B: a 401-triggered rotation whose Keychain write failed is re-persisted within 60 s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const f = nativeRuntime("main", "macos");
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    await nativeBridge.initializeSecureCredentialStorage();
    const baseInvoke = f.invoke.getMockImplementation()!;
    let failures = 1;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set" && failures-- > 0) throw Error("Keychain locked");
      return baseInvoke(cmd, args);
    });
    const refreshCalls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/refresh") {
        refreshCalls.push(JSON.parse(init!.body as string).refreshToken);
        return Response.json(nativeTokens(refreshCalls.length === 1 ? "rotated" : "rotated2"));
      }
      if (bearer(init) === "Bearer access-old") return Response.json({ error: { code: "unauthorized", message: "expired" } }, { status: 401 });
      return Response.json({ providers: [] });
    }));
    const adapter = new RealBackendAdapter("https://app.example.com");
    const stop = startNativeSessionRenewal(adapter, { isCurrent: () => true, onExpired: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);

    const outcome = await adapter.listProviders().then(() => "ok", (e: Error) => `rejected: ${e.message}`);
    const persisted = () => (JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse).refreshToken;
    const memory = sessionStorageVault.getNativeTokens()?.refreshToken;
    const at0 = persisted();
    await vi.advanceTimersByTimeAsync(61_000);
    const at61s = persisted();
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    const at13m = persisted();
    stop();
    console.log(`[B] listProviders=${outcome} memory=${memory} persisted@0=${at0} @61s=${at61s} @13m=${at13m} refreshCalls=${refreshCalls.join(",")}`);
    expect(at61s).toBe("refresh-token-rotated");
  });

  it("C: boot keeps the rotated memory session, persists after 30s and the next launch retains login and direct keys", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T10:00:00Z"));
    const f = nativeRuntime("main", "macos");
    f.entries["session:native_tokens"] = JSON.stringify({ ...nativeTokens(), expiresAt: Date.now() - 1_000 });
    f.entries[DIRECT_KEY] = "sk-user-direct-key";
    const baseInvoke = f.invoke.getMockImplementation()!;
    let failures = 1;
    f.invoke.mockImplementation(async (cmd, args) => {
      if (cmd === "secure_store_set" && failures-- > 0) throw Error("Keychain locked");
      return baseInvoke(cmd, args);
    });
    const consumed = new Set<string>();
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/auth/refresh") {
        const token = JSON.parse(init!.body as string).refreshToken as string;
        if (consumed.has(token)) return Response.json({ error: { code: "refresh_token_reused", message: "reused", retryable: false } }, { status: 401 });
        consumed.add(token);
        return Response.json(nativeTokens("rotated"));
      }
      if (bearer(init) === "Bearer access-old") return Response.json({ error: { code: "unauthorized", message: "expired" } }, { status: 401 });
      if (url.pathname === "/api/auth/me") return Response.json(nativeTokens("rotated"));
      if (url.pathname === "/api/providers") return Response.json({ providers: [] });
      if (url.pathname === "/api/sync/pull") return syncPull(url);
      throw Error(`Unexpected request ${url.pathname}`);
    }));
    const adapter = (label: string) => {
      const a = new RealBackendAdapter("https://app.example.com");
      vi.spyOn(a, "connectRealtime").mockReturnValue({ sendAck: () => undefined, disconnect: () => undefined });
      void label;
      return a;
    };

    nativeBridge.setTauriRuntimeForTests(f.runtime);
    await useAppStore.getState().boot(adapter("launch1"));
    const launch1 = {
      user: useAppStore.getState().user?.id ?? null,
      memory: sessionStorageVault.getNativeTokens()?.refreshToken,
      persisted: (JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse).refreshToken,
    };

    expect(launch1.user).toBe("native-user");
    expect(launch1.persisted).toBe("refresh-token-old");
    await vi.advanceTimersByTimeAsync(29_999);
    expect((JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse).refreshToken).toBe("refresh-token-old");
    await vi.advanceTimersByTimeAsync(1);
    expect((JSON.parse(f.entries["session:native_tokens"]!) as AuthTokenResponse).refreshToken).toBe("refresh-token-rotated");

    // Next process launch: fresh credential cache hydrated from the OS vault.
    useAppStore.setState({ toastMessage: null });
    nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
    nativeBridge.setTauriRuntimeForTests(f.runtime);
    await useAppStore.getState().boot(adapter("launch2"));
    await flushSecureCredentialWrites(() => undefined).catch(() => undefined);
    const launch2 = {
      user: useAppStore.getState().user?.id ?? null,
      tokens: f.entries["session:native_tokens"] ? "present" : "removed",
      directKey: f.entries[DIRECT_KEY] ? "retained" : "deleted",
    };
    console.log(`[C] launch1=${JSON.stringify(launch1)} launch2=${JSON.stringify(launch2)}`);
    expect(launch1.user).toBe("native-user");
    expect(launch2.user).toBe("native-user");
    expect(launch2.directKey).toBe("retained");
  });
});
