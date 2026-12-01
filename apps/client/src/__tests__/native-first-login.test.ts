import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSecureCredentialBackendForTests, sessionStorageVault } from "../lib/local-vault.js";
import { RealBackendAdapter } from "../services/real-adapter.js";
import { nativeBridge } from "../services/tauri-bridge.js";
import { nativeRuntime, nativeTokens } from "./native-fixture.js";

beforeEach(() => {
  resetSecureCredentialBackendForTests();
  nativeBridge.setTauriRuntimeForTests(null);
  localStorage.clear();
});

afterEach(() => {
  nativeBridge.setTauriRuntimeForTests(null);
  resetSecureCredentialBackendForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("first Access Key login transport", () => {
  it.each(["macos", "android", "ios"] as const)(
    "%s logs in with an empty vault without credentialed CORS",
    async (platform) => {
      const f = nativeRuntime("main", platform);
      nativeBridge.setTauriRuntimeForTests(f.runtime);
      const tokens = nativeTokens("first-login");
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
        // Reproduce a WebView rejecting the server's non-credentialed CORS.
        if (init?.credentials !== "omit") throw new TypeError("Failed to fetch");
        expect(new Headers(init.headers).has("Authorization")).toBe(false);
        return Response.json(tokens);
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await new RealBackendAdapter("https://app.example.com")
        .loginWithAccessKey({ accessKey: "first-login-test-access-key-32chars", deviceName: "Test", platform });

      expect(result.mode).toBe("native_bearer");
      expect(sessionStorageVault.getNativeTokens()?.deviceId).toBe(tokens.deviceId);
      expect(JSON.parse(f.entries["session:native_tokens"]!)).toEqual(tokens);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps Web login in Cookie mode", async () => {
    const { accessToken: _access, refreshToken: _refresh, ...session } = nativeTokens();
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(init?.credentials).toBe("include");
      return Response.json(session);
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await new RealBackendAdapter("https://app.example.com")
      .loginWithAccessKey({ accessKey: "first-login-test-access-key-32chars", deviceName: "Browser", platform: "web" });
    expect(result.mode).toBe("web_cookie");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
