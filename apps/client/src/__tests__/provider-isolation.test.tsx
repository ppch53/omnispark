import { render, screen, within } from "@testing-library/react";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsModal } from "../components/settings/SettingsModal.js";
import { localDirectKeyVault, sessionStorageVault } from "../lib/local-vault.js";
import { MockBackendAdapter } from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

describe("SharedProviderView read-only isolation & Direct-mode local-only API key", () => {
  beforeEach(() => {
    window.localStorage.clear();
    sessionStorageVault.purgeAllSessionData();
  });

  it("physically omits baseUrl/keys on SharedProviderView for member accounts and renders strictly read-only UI", async () => {
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("member");

    await useAppStore.getState().boot(mock);
    const providers = useAppStore.getState().providers;
    expect(providers.length).toBeGreaterThan(0);

    const shared = providers.find((p) => p.isShared);
    expect(shared).toBeDefined();
    // Physical schema check: NO baseUrl, hasApiKey, apiKeyHint, sharedWithMembers, sharedModelIds!
    expect("baseUrl" in (shared as Record<string, unknown>)).toBe(false);
    expect("hasApiKey" in (shared as Record<string, unknown>)).toBe(false);
    expect("apiKeyHint" in (shared as Record<string, unknown>)).toBe(false);
    expect("sharedModelIds" in (shared as Record<string, unknown>)).toBe(false);
    // Admin-only `gpt-5.4-pro` must NOT leak to member's shared models
    expect(shared!.models.some((m) => m.id === "gpt-5.4-pro")).toBe(false);

    // Open Settings -> Providers tab as Member
    useAppStore.getState().openSettings("providers");
    render(<SettingsModal />);

    const readonlySection = screen.getByTestId("shared-providers-readonly-section");
    expect(readonlySection).toBeInTheDocument();
    expect(within(readonlySection).queryByText(/api\.openai\.com/i)).toBeNull();
    expect(within(readonlySection).queryByText(/sk-/i)).toBeNull();
    expect(within(readonlySection).queryByRole("button", { name: /测试连通/ })).toBeNull();
    expect(within(readonlySection).queryByRole("button", { name: /删除/ })).toBeNull();
  });

  it("never uploads apiKey in UpsertProviderRequest when routeMode === 'direct' and stores key only in localDirectKeyVault", async () => {
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    const upsertSpy = vi.spyOn(mock, "upsertProvider");

    await useAppStore.getState().boot(mock);
    const adminUser = useAppStore.getState().user!;
    expect(adminUser.role).toBe("admin");

    await useAppStore.getState().saveOwnProvider(
      {
        name: "My Local Direct Claude",
        kind: "anthropic",
        routeMode: "direct",
        baseUrl: "https://api.anthropic.com",
        // Even if caller accidentally passed an apiKey field, store MUST strip it before calling adapter!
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
    expect(sentPayload.apiKey).toBeUndefined();
    expect("apiKey" in sentPayload).toBe(false);

    // Verify the key IS stored locally on-device in localDirectKeyVault
    const createdProv = useAppStore
      .getState()
      .providers.find((p) => p.name === "My Local Direct Claude")!;
    expect(createdProv).toBeDefined();
    expect(localDirectKeyVault.getKey(adminUser.id, createdProv.id)).toBe(
      "sk-ant-local-secret-9999",
    );
  });
});
