import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { nativeRuntime, nativeTokens } from "./native-fixture.js";

class TestSocket {
  static OPEN = 1;
  static instances: TestSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  constructor(_url: string) { TestSocket.instances.push(this); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  replaced() { this.readyState = 3; this.onclose?.({ code: 4009 }); }
}
beforeEach(() => {
  vi.useFakeTimers(); TestSocket.instances = [];
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.stubGlobal("WebSocket", TestSocket);
});
afterEach(() => {
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("PR7 P1-1 WebSocket ownership", () => {
  it.each(["selection", "unknown"])("refuses a WebSocket or ticket request in %s even if called outside the store", async (label) => {
    nativeBridge.setTauriRuntimeForTests(nativeRuntime(label).runtime);
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const status = vi.fn();
    const handle = new RealBackendAdapter().connectRealtime({ onFrame: vi.fn(), onStatusChange: status });
    await vi.advanceTimersByTimeAsync(60_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(TestSocket.instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith("disconnected");
    handle.disconnect();
  });

  it("treats 4009 as terminal without reconnecting on visibility or deleting the session", async () => {
    const f = nativeRuntime("main");
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    nativeBridge.setTauriRuntimeForTests(f.runtime); await nativeBridge.initializeSecureCredentialStorage();
    const statuses = vi.fn();
    const handle = new RealBackendAdapter().connectRealtime({ onFrame: vi.fn(), onStatusChange: statuses });
    await vi.advanceTimersByTimeAsync(0);
    const socket = TestSocket.instances[0]!;
    socket.open(); socket.replaced();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(TestSocket.instances).toHaveLength(1);
    expect(statuses).toHaveBeenLastCalledWith("disconnected");
    expect(sessionStorageVault.getNativeTokens()).not.toBeNull();
    handle.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });
});
