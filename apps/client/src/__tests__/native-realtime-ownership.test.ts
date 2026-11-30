import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { deferred, nativeRuntime, nativeTokens } from "./native-fixture.js";

class TestSocket {
  static OPEN = 1;
  static instances: TestSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn(() => {
    if (this.readyState !== TestSocket.OPEN) throw new DOMException("Socket is not open", "InvalidStateError");
  });
  constructor(_url: string) { TestSocket.instances.push(this); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  replaced() { this.readyState = 3; this.onclose?.({ code: 4009 }); }
}
const handles: Array<{ disconnect(): void }> = [];
beforeEach(() => {
  vi.useFakeTimers(); TestSocket.instances = [];
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.stubGlobal("WebSocket", TestSocket);
});
afterEach(() => {
  for (const handle of handles.splice(0)) handle.disconnect();
  nativeBridge.setTauriRuntimeForTests(null); resetSecureCredentialBackendForTests();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("PR7 P1-1 WebSocket ownership", () => {
  async function mainHandle() {
    const f = nativeRuntime("main");
    f.entries["session:native_tokens"] = JSON.stringify(nativeTokens());
    nativeBridge.setTauriRuntimeForTests(f.runtime); await nativeBridge.initializeSecureCredentialStorage();
    const status = vi.fn();
    const frame = vi.fn();
    const handle = new RealBackendAdapter().connectRealtime({ onFrame: frame, onStatusChange: status });
    handles.push(handle);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    return { handle, status, frame };
  }

  it("isolates retained callbacks from a CONNECTING socket after visibility replaces it", async () => {
    const { handle, status, frame } = await mainHandle();
    const old = TestSocket.instances[0]!;
    const oldOpen = old.onopen!;
    const oldError = old.onerror!;
    const oldClose = old.onclose!;
    const oldMessage = old.onmessage!;
    document.dispatchEvent(new Event("visibilitychange"));
    const current = TestSocket.instances[1]!;
    expect(old.readyState).toBe(3);
    expect(() => oldOpen()).not.toThrow();
    oldError();
    expect(current.readyState).toBe(0);
    expect(current.send).not.toHaveBeenCalled();
    current.open();
    current.onmessage!({ data: JSON.stringify({ type: "auth:ok", userId: "native-user", deviceId: "native-device", syncEpoch: "epoch", latestCursor: 0, minValidCursor: 0, serverTime: Date.now() }) });
    oldClose({ code: 4009 });
    oldMessage({ data: JSON.stringify({ type: "providers:changed" }) });
    expect(frame).not.toHaveBeenCalledWith({ type: "providers:changed" });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(current.readyState).toBe(TestSocket.OPEN);
    expect(current.send.mock.calls).toHaveLength(2); // its auth and its heartbeat
    expect(status).toHaveBeenLastCalledWith("connected");
    handle.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears an old authentication deadline without closing the newer socket", async () => {
    const { handle } = await mainHandle();
    await vi.advanceTimersByTimeAsync(1000);
    document.dispatchEvent(new Event("visibilitychange"));
    const current = TestSocket.instances[1]!;
    await vi.advanceTimersByTimeAsync(4000);
    expect(current.readyState).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(current.readyState).toBe(3);
    handle.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores an obsolete ticket response when two connection attempts finish out of order", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const fetchMock = vi.fn().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    vi.stubGlobal("fetch", fetchMock);
    const handle = new RealBackendAdapter("https://app.example.com").connectRealtime({ onFrame: vi.fn() });
    handles.push(handle);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    second.resolve(Response.json({ ticket: "new-ticket-0123456789", expiresAt: Date.now() + 30_000 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(TestSocket.instances).toHaveLength(1);
    first.resolve(Response.json({ ticket: "old-ticket-0123456789", expiresAt: Date.now() + 30_000 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(TestSocket.instances).toHaveLength(1);
    const socket = TestSocket.instances[0]!;
    socket.open();
    expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth", ticket: "new-ticket-0123456789" }));
  });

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
