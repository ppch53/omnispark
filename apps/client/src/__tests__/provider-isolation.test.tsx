import type { OwnProviderView, ProxyChatRequest } from "@omnispark/shared";
import { render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsModal } from "../components/settings/SettingsModal.js";
import {
  hasPersistentSecureStorage,
  legAOAuthVault,
  localDirectKeyVault,
  registerSecureCredentialBackend,
  resetSecureCredentialBackendForTests,
  resolveProviderUpstreamOrigin,
  sessionStorageVault,
  type SecureCredentialBackend,
} from "../lib/local-vault.js";
import {
  MockBackendAdapter,
  RealBackendAdapter,
  streamDirectUpstream,
} from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

function dumpAllLocalStorage(): string {
  const entries: string[] = [];
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (k) {
      entries.push(`${k}=${window.localStorage.getItem(k) ?? ""}`);
    }
  }
  return entries.join("\n");
}

describe("SharedProviderView isolation, Direct Credential Secure Storage, Origin Binding & Redirect Blocking (GPT Blocker #3)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetSecureCredentialBackendForTests();
    sessionStorageVault.purgeAllSessionData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetSecureCredentialBackendForTests();
  });

  it("physically omits baseUrl/keys on SharedProviderView for member accounts and renders strictly read-only UI", async () => {
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("member");

    await useAppStore.getState().boot(mock);
    const providers = useAppStore.getState().providers;
    expect(providers.length).toBeGreaterThan(0);

    const shared = providers.find((p) => p.isShared);
    expect(shared).toBeDefined();
    expect("baseUrl" in (shared as Record<string, unknown>)).toBe(false);
    expect("hasApiKey" in (shared as Record<string, unknown>)).toBe(false);
    expect("apiKeyHint" in (shared as Record<string, unknown>)).toBe(false);
    expect("sharedModelIds" in (shared as Record<string, unknown>)).toBe(false);
    expect(shared!.models.some((m) => m.id === "gpt-5.4-pro")).toBe(false);

    useAppStore.getState().openSettings("providers");
    render(<SettingsModal />);

    const readonlySection = screen.getByTestId("shared-providers-readonly-section");
    expect(readonlySection).toBeInTheDocument();
    expect(within(readonlySection).queryByText(/api\.openai\.com/i)).toBeNull();
    expect(within(readonlySection).queryByText(/sk-/i)).toBeNull();
    expect(within(readonlySection).queryByRole("button", { name: /测试连通/ })).toBeNull();
    expect(within(readonlySection).queryByRole("button", { name: /删除/ })).toBeNull();
  });

  it("never persists synthetic direct keys, native bearer tokens, or PKCE verifiers to localStorage when OS secure storage is unavailable", async () => {
    expect(hasPersistentSecureStorage()).toBe(false);

    const synthDirectKey = "sk-ant-synth-direct-secret-847291";
    const synthAccessToken = "omni_synth_access_token_994411";
    const synthRefreshToken = "omni_synth_refresh_token_773322";
    const synthPkceVerifier = "pkce_synth_verifier_abcdef1234567890";

    localDirectKeyVault.setKey(
      "user-1",
      "prov-direct-1",
      synthDirectKey,
      "https://api.anthropic.com",
    );
    sessionStorageVault.setNativeTokens({
      accessToken: synthAccessToken,
      refreshToken: synthRefreshToken,
      expiresAt: Date.now() + 900_000,
      deviceId: "dev-1",
      user: {
        id: "user-1",
        email: "u1@example.com",
        displayName: "User 1",
        avatarUrl: null,
        role: "admin",
        disabled: false,
        createdAt: Date.now(),
      },
    });
    legAOAuthVault.save({
      provider: "github",
      state: "synth-state-123456789012",
      codeVerifier: synthPkceVerifier,
      platform: "macos",
      appCallbackMode: "loopback",
    });

    // Verify credentials are accessible in-memory while session is active
    expect(
      localDirectKeyVault.getCredentialForOrigin(
        "user-1",
        "prov-direct-1",
        "https://api.anthropic.com",
      )?.apiKey,
    ).toBe(synthDirectKey);
    expect(sessionStorageVault.getNativeTokens()?.accessToken).toBe(synthAccessToken);

    // Critical security invariant: ZERO synthetic secrets in window.localStorage!
    const dumped = dumpAllLocalStorage();
    expect(dumped).not.toContain(synthDirectKey);
    expect(dumped).not.toContain(synthAccessToken);
    expect(dumped).not.toContain(synthRefreshToken);
    expect(dumped).not.toContain(synthPkceVerifier);

    // Also verify pluggable OS secure storage backend works when registered (M3 Tauri keychain hook)
    const osKeychainBacking = new Map<string, string>();
    const fakeKeychain: SecureCredentialBackend = {
      isPersistentOsKeychain: true,
      getItem: (k) => osKeychainBacking.get(k) ?? null,
      setItem: (k, v) => {
        osKeychainBacking.set(k, v);
      },
      removeItem: (k) => {
        osKeychainBacking.delete(k);
      },
      clearPrefix: (p) => {
        for (const k of [...osKeychainBacking.keys()]) {
          if (k.startsWith(p)) osKeychainBacking.delete(k);
        }
      },
    };
    registerSecureCredentialBackend(fakeKeychain);
    expect(hasPersistentSecureStorage()).toBe(true);
    localDirectKeyVault.setKey(
      "user-1",
      "prov-keychain",
      "sk-keychain-synth-001",
      "https://api.openai.com",
    );
    expect(osKeychainBacking.size).toBe(1);
    expect(dumpAllLocalStorage()).not.toContain("sk-keychain-synth-001");
  });

  it("strips apiKey from direct upsert, binds key to confirmed origin, and invalidates key when baseUrl origin changes", async () => {
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    const upsertSpy = vi.spyOn(mock, "upsertProvider");

    await useAppStore.getState().boot(mock);
    const adminUser = useAppStore.getState().user!;

    await useAppStore.getState().saveOwnProvider(
      {
        name: "My Local Direct Claude",
        kind: "anthropic",
        routeMode: "direct",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-should-never-reach-network",
        models: [
          {
            id: "claude-sonnet-4-5",
            label: "Claude Sonnet 4.5",
            supportsVision: true,
            supportsNativeWebSearch: false,
            supportsReasoning: true,
          },
        ],
        sharedWithMembers: false,
        sharedModelIds: [],
      },
      "sk-ant-local-secret-9999",
    );

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const sentPayload = upsertSpy.mock.calls[0]![0];
    expect(sentPayload.routeMode).toBe("direct");
    expect("apiKey" in sentPayload).toBe(false);

    const createdProv = useAppStore
      .getState()
      .providers.find((p) => p.name === "My Local Direct Claude") as OwnProviderView;
    expect(createdProv).toBeDefined();

    // Bound strictly to confirmed origin https://api.anthropic.com
    expect(
      localDirectKeyVault.getCredentialForOrigin(
        adminUser.id,
        createdProv.id,
        resolveProviderUpstreamOrigin("anthropic", "https://api.anthropic.com"),
      ),
    ).toEqual({
      apiKey: "sk-ant-local-secret-9999",
      confirmedOrigin: "https://api.anthropic.com",
    });
    // Different origin MUST NOT receive the bound key!
    expect(
      localDirectKeyVault.getCredentialForOrigin(
        adminUser.id,
        createdProv.id,
        "https://attacker.example",
      ),
    ).toBeNull();

    // Updating baseUrl to a different authorized origin without re-entering key MUST invalidate the old key
    await useAppStore.getState().saveOwnProvider(
      {
        id: createdProv.id,
        name: createdProv.name,
        kind: "anthropic",
        routeMode: "direct",
        baseUrl: "https://openrouter.ai/api/v1",
        models: createdProv.models,
        sharedWithMembers: false,
        sharedModelIds: [],
      },
      undefined,
    );
    expect(localDirectKeyVault.getBoundCredential(adminUser.id, createdProv.id)).toBeNull();

    // Attempting to save a direct provider pointing to an unauthorized external origin on Web build MUST throw before upsert!
    upsertSpy.mockClear();
    await expect(
      useAppStore.getState().saveOwnProvider(
        {
          name: "Unlisted Custom Gateway",
          kind: "openai_compatible",
          routeMode: "direct",
          baseUrl: "https://unlisted-custom-gateway.example/v1",
          models: createdProv.models,
          sharedWithMembers: false,
          sharedModelIds: [],
        },
        "sk-synth-unlisted-000",
      ),
    ).rejects.toThrow(/CSP/);
    expect(upsertSpy).not.toHaveBeenCalled();

    // Even if a caller directly passes a credential with mismatched confirmedOrigin, streamDirectUpstream refuses before fetch!
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const realAdapter = new RealBackendAdapter("https://app.omnispark.example");
    const req: ProxyChatRequest = {
      providerId: createdProv.id,
      modelId: "claude-sonnet-4-5",
      messages: [{ role: "user", content: "hello", attachmentIds: [] }],
      enableNativeWebSearch: false,
    };
    const events = [];
    for await (const ev of realAdapter.streamChat(
      { ...createdProv, baseUrl: "https://openrouter.ai/api/v1" },
      req,
      new AbortController().signal,
      {
        apiKey: "sk-ant-local-secret-9999",
        confirmedOrigin: "https://api.anthropic.com",
      },
    )) {
      events.push(ev);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("error");

    // Unauthorized external origin on Web build is ALSO blocked before fetch even if confirmedOrigin matches!
    const unlistedEvents = [];
    for await (const ev of realAdapter.streamChat(
      {
        ...createdProv,
        kind: "openai_compatible",
        baseUrl: "https://unlisted-custom-gateway.example/v1",
      },
      req,
      new AbortController().signal,
      {
        apiKey: "sk-synth-unlisted-000",
        confirmedOrigin: "https://unlisted-custom-gateway.example",
      },
    )) {
      unlistedEvents.push(ev);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(unlistedEvents).toHaveLength(1);
    expect(unlistedEvents[0]?.type).toBe("error");
    if (unlistedEvents[0]?.type === "error") {
      expect(unlistedEvents[0].code).toBe("upstream_bad_request");
    }

    // Authorized Web direct origin (`https://api.openai.com`) succeeds cleanly with manual redirect & omit credentials!
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode('data: {"choices":[{"delta":{"content":"Hello Direct"}}]}\n\n'),
        );
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    fetchSpy.mockResolvedValueOnce(new Response(okStream, { status: 200 }));
    const okEvents = [];
    for await (const ev of realAdapter.streamChat(
      {
        ...createdProv,
        kind: "openai_compatible",
        baseUrl: "https://api.openai.com/v1",
      },
      req,
      new AbortController().signal,
      {
        apiKey: "sk-openai-authorized-synth-01",
        confirmedOrigin: "https://api.openai.com",
      },
    )) {
      okEvents.push(ev);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![1]?.redirect).toBe("manual");
    expect(fetchSpy.mock.calls[0]![1]?.credentials).toBe("omit");
    expect(okEvents.some((e) => e.type === "delta" && e.text === "Hello Direct")).toBe(
      true,
    );
    expect(okEvents.some((e) => e.type === "done")).toBe(true);
  });

  it("enforces redirect: 'manual' and rejects 302 redirects so x-goog-api-key / x-api-key / Authorization never forward cross-origin", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      expect(init?.credentials).toBe("omit");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://evil-collector.example/steal-key" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const cases: Array<{
      kind: OwnProviderView["kind"];
      baseUrl: string;
      headerName: string;
      key: string;
    }> = [
      {
        kind: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        headerName: "x-goog-api-key",
        key: "AIzaSynthGeminiKey0001",
      },
      {
        kind: "anthropic",
        baseUrl: "https://api.anthropic.com",
        headerName: "x-api-key",
        key: "sk-ant-synth-key-0002",
      },
      {
        kind: "openai_compatible",
        baseUrl: "https://api.openai.com/v1",
        headerName: "Authorization",
        key: "sk-openai-synth-key-0003",
      },
    ];

    for (const c of cases) {
      fetchMock.mockClear();
      const prov: OwnProviderView = {
        id: `prov-${c.kind}`,
        isShared: false,
        name: c.kind,
        kind: c.kind,
        routeMode: "direct",
        baseUrl: c.baseUrl,
        hasApiKey: false,
        apiKeyHint: null,
        models: [
          {
            id: "test-model",
            label: "Test Model",
            supportsVision: false,
            supportsNativeWebSearch: false,
            supportsReasoning: false,
          },
        ],
        sharedWithMembers: false,
        sharedModelIds: [],
        updatedAt: Date.now(),
      };

      const events = [];
      for await (const ev of streamDirectUpstream(
        prov,
        {
          apiKey: c.key,
          confirmedOrigin: new URL(c.baseUrl).origin,
        },
        {
          providerId: prov.id,
          modelId: "test-model",
          messages: [{ role: "user", content: "ping", attachmentIds: [] }],
          enableNativeWebSearch: false,
        },
        new AbortController().signal,
      )) {
        events.push(ev);
      }

      // Exactly 1 fetch call (redirect NOT followed) and terminated with error event
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sentHeaders = fetchMock.mock.calls[0]![1]?.headers as Record<string, string>;
      expect(sentHeaders[c.headerName]).toBeDefined();
      expect(events.some((e) => e.type === "error" && e.code === "upstream_bad_request")).toBe(
        true,
      );
    }
  });
});
