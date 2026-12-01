import {
  DEFAULT_SELECTION_PRESETS,
  type DeviceCodePreviewResponse,
  type DeviceSessionView,
  type InviteView,
  type OwnProviderView,
  type ProviderKind,
  type ProviderRouteMode,
  type SelectionPreset,
  type SharedProviderView,
  type User,
} from "@omnispark/shared";
import {
  Check,
  CheckCircle2,
  Copy,
  DatabaseBackup,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  Smartphone,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import {
  hasPersistentSecureStorage,
  localDirectKeyVault,
  resolveProviderUpstreamOrigin,
} from "../../lib/local-vault.js";
import {
  nativeBridge,
} from "../../services/index.js";
import { getActiveBackendAdapter, useAppStore } from "../../store/app-store.js";

type SettingsTab = "account" | "providers" | "selection" | "admin";

export const SettingsModal: React.FC = () => {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const settingsInitialTab = useAppStore((s) => s.settingsInitialTab);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const user = useAppStore((s) => s.user);
  const capabilities = useAppStore((s) => s.capabilities);

  const [tab, setTab] = useState<SettingsTab>(settingsInitialTab);

  useEffect(() => {
    if (settingsOpen) {
      if (
        settingsInitialTab === "selection" &&
        !capabilities.supportsGlobalSelection
      ) {
        setTab("account");
      } else if (settingsInitialTab === "admin" && user?.role !== "admin") {
        setTab("account");
      } else {
        setTab(settingsInitialTab);
      }
    }
  }, [settingsOpen, settingsInitialTab, capabilities.supportsGlobalSelection, user?.role]);

  if (!settingsOpen || !user) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-6 backdrop-blur-[2px]"
      style={{
        paddingTop: "max(0.75rem, env(safe-area-inset-top, 0px))",
        paddingRight: "max(0.75rem, env(safe-area-inset-right, 0px))",
        paddingBottom: "max(0.75rem, env(safe-area-inset-bottom, 0px))",
        paddingLeft: "max(0.75rem, env(safe-area-inset-left, 0px))",
      }}
    >
      <div className="flex h-[84dvh] max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line/80 bg-canvas-surface shadow-floating sm:flex-row">
        {/* Left Navigation */}
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-line/70 bg-canvas-subtle/70 p-2.5 sm:w-48 sm:flex-col sm:border-b-0 sm:border-r">
          <div className="hidden px-2.5 pt-1.5 pb-2.5 text-xs font-semibold tracking-tight text-ink-muted sm:block">
            设置
          </div>

          <TabNavItem
            active={tab === "account"}
            onClick={() => setTab("account")}
            icon={<Laptop className="h-3.5 w-3.5" />}
            label="账户与设备配对"
          />

          <TabNavItem
            active={tab === "providers"}
            onClick={() => setTab("providers")}
            icon={<Sparkles className="h-3.5 w-3.5" />}
            label="模型与渠道"
          />

          {/* Non-Goal Guard: Hide global selection settings when supportsGlobalSelection === false (e.g. iOS SideStore!) */}
          {capabilities.supportsGlobalSelection ? (
            <TabNavItem
              active={tab === "selection"}
              onClick={() => setTab("selection")}
              icon={<Shield className="h-3.5 w-3.5" />}
              label="划词与快捷键"
            />
          ) : null}

          {user.role === "admin" ? (
            <TabNavItem
              active={tab === "admin"}
              onClick={() => setTab("admin")}
              icon={<Users className="h-3.5 w-3.5" />}
              label="亲友与系统管理"
            />
          ) : null}
        </nav>

        {/* Right Content Area */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center justify-between border-b border-line/70 px-5">
            <h2 className="text-sm font-semibold tracking-tight text-ink">
              {tab === "account"
                ? "账户与设备"
                : tab === "providers"
                  ? "模型与渠道"
                  : tab === "selection"
                    ? "划词与快捷键"
                    : "系统管理"}
            </h2>
            <button
              id="btn-close-settings"
              type="button"
              onClick={closeSettings}
              className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink"
              aria-label="关闭设置窗口"
            >
              <X className="h-4 w-4" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto p-5">
            {tab === "account" ? <AccountAndPairingSection /> : null}
            {tab === "providers" ? <ProvidersManagementSection /> : null}
            {tab === "selection" && capabilities.supportsGlobalSelection ? (
              <SelectionPreferencesSection />
            ) : null}
            {tab === "admin" && user.role === "admin" ? (
              <AdminConsoleSection />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
};

const TabNavItem: React.FC<{
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}> = ({ active, onClick, icon, label }) => (
  <button
    type="button"
    onClick={onClick}
    className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors ${
      active
        ? "bg-canvas-surface text-ink shadow-sm ring-1 ring-inset ring-line/70"
        : "text-ink-secondary hover:bg-canvas-surface/60 hover:text-ink"
    }`}
  >
    <span className={active ? "text-accent" : "text-ink-muted"}>{icon}</span>
    <span>{label}</span>
  </button>
);

/* ======================== 1. Account, Theme & Device Pairing Preview ======================== */

const AccountAndPairingSection: React.FC = () => {
  const user = useAppStore((s) => s.user)!;
  const preferences = useAppStore((s) => s.sync.preferences);
  const updatePreferences = useAppStore((s) => s.updatePreferences);
  const logoutAndPurge = useAppStore((s) => s.logoutAndPurge);
  const showToast = useAppStore((s) => s.showToast);

  const adapter = getActiveBackendAdapter();
  const [devices, setDevices] = useState<DeviceSessionView[]>([]);
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [previewInfo, setPreviewInfo] =
    useState<DeviceCodePreviewResponse | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairBusy, setPairBusy] = useState(false);

  const loadDevices = async () => {
    try {
      const list = await adapter.listDevices();
      setDevices(list);
    } catch {
      // Ignore
    }
  };

  useEffect(() => {
    void loadDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePreviewCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setPairError(null);
    setPreviewInfo(null);
    const cleaned = pairCodeInput.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(cleaned)) {
      setPairError("请输入 6 位配对码");
      return;
    }
    setPairBusy(true);
    try {
      // CONTRACT §2.3: Always preview BEFORE decision!
      const preview = await adapter.previewDeviceCode({ userCode: cleaned });
      setPreviewInfo(preview);
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "查询配对设备失败");
    } finally {
      setPairBusy(false);
    }
  };

  const handleDecision = async (decision: "approve" | "deny") => {
    if (!previewInfo) return;
    setPairBusy(true);
    try {
      await adapter.decideDeviceCode({
        userCode: previewInfo.userCode,
        decision,
      });
      setPreviewInfo(null);
      setPairCodeInput("");
      await loadDevices();
      showToast(
        decision === "approve" ? "success" : "info",
        decision === "approve"
          ? `已批准「${previewInfo.deviceName}」`
          : `已拒绝「${previewInfo.deviceName}」`,
      );
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setPairBusy(false);
    }
  };

  const currentTheme = preferences?.theme ?? "system";

  return (
    <div className="space-y-5">
      {/* Theme Selector */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line/80 bg-canvas-subtle/40 px-4 py-3.5">
        <h3 className="text-xs font-medium text-ink">外观</h3>
        <div className="inline-flex rounded-lg bg-canvas-subtle p-0.5 text-xs font-medium ring-1 ring-inset ring-line/60">
          {(
            [
              { id: "system", label: "跟随系统" },
              { id: "light", label: "浅色" },
              { id: "dark", label: "深色" },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => void updatePreferences({ theme: opt.id })}
              className={`rounded-md px-3 py-1 transition-all ${
                currentTheme === opt.id
                  ? "bg-canvas-surface text-ink shadow-sm"
                  : "text-ink-secondary hover:text-ink"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </section>

      {/* Pair New Device (`POST /api/auth/device/preview` -> `POST /api/auth/device/decision`) */}
      <section className="rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <h3 className="text-xs font-medium text-ink">配对新设备</h3>

        <form onSubmit={(e) => void handlePreviewCode(e)} className="mt-3 flex gap-2">
          <input
            id="settings-device-pair-input"
            type="text"
            maxLength={6}
            value={pairCodeInput}
            onChange={(e) => setPairCodeInput(e.target.value.toUpperCase())}
            placeholder={adapter.isMock ? "6 位配对码（如 PAIR88）" : "6 位配对码"}
            className="w-48 rounded-lg border border-line bg-canvas-surface px-3 py-1.5 font-mono text-xs tracking-widest uppercase text-ink placeholder:tracking-normal placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
          />
          <button
            id="btn-preview-device-code"
            type="submit"
            disabled={pairBusy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
          >
            {pairBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            <span>查询</span>
          </button>
        </form>

        {pairError ? (
          <div className="mt-2.5 text-xs text-red-600 dark:text-red-400">
            {pairError}
          </div>
        ) : null}

        {previewInfo ? (
          <div
            data-testid="device-preview-card"
            className="mt-3.5 rounded-xl border border-accent/30 bg-accent-soft/45 p-3.5 text-xs"
          >
            <div className="font-medium text-ink">确认配对设备</div>
            <dl className="mt-2 grid grid-cols-[64px_1fr] gap-y-1.5 text-ink-secondary">
              <dt className="text-ink-muted">设备</dt>
              <dd className="font-medium text-ink">{previewInfo.deviceName}</dd>
              <dt className="text-ink-muted">平台</dt>
              <dd className="font-mono uppercase text-ink">{previewInfo.platform}</dd>
              <dt className="text-ink-muted">来源 IP</dt>
              <dd className="font-mono text-ink">
                {previewInfo.requestedIpHint ?? "未知"}
              </dd>
              <dt className="text-ink-muted">有效期</dt>
              <dd className="tabular-nums text-ink">
                {new Date(previewInfo.expiresAt).toLocaleTimeString()}
              </dd>
            </dl>
            <div className="mt-3 flex items-center gap-2">
              <button
                id="btn-approve-device"
                type="button"
                disabled={pairBusy}
                onClick={() => void handleDecision("approve")}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-emerald-700"
              >
                批准
              </button>
              <button
                id="btn-deny-device"
                type="button"
                disabled={pairBusy}
                onClick={() => void handleDecision("deny")}
                className="rounded-lg border border-red-500/35 px-3 py-1.5 font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400"
              >
                拒绝
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Active Device Sessions & Logout */}
      <section className="rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-xs font-medium text-ink">已登录设备</h3>
            <div className="mt-0.5 truncate text-[11px] text-ink-muted">
              {user.email ?? user.displayName}
            </div>
          </div>
          <button
            id="btn-logout-all-local"
            type="button"
            onClick={() => void logoutAndPurge()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-red-500/25 bg-red-500/[0.07] px-2.5 py-1.5 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/15 dark:text-red-400"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>退出登录</span>
          </button>
        </div>

        <div className="mt-3 divide-y divide-line/60">
          {devices.map((dev) => (
            <div
              key={dev.deviceId}
              className="flex items-center justify-between py-2.5 text-xs"
            >
              <div className="flex items-center gap-2.5">
                <Smartphone className="h-4 w-4 text-ink-muted" />
                <div>
                  <div className="flex items-center gap-1.5 font-medium text-ink">
                    <span>{dev.deviceName}</span>
                    {dev.current ? (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                        本机
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] text-ink-muted tabular-nums">
                    {dev.platform.toUpperCase()} ·{" "}
                    {new Date(dev.lastSeenAt).toLocaleString()}
                  </div>
                </div>
              </div>
              {!dev.current ? (
                <button
                  type="button"
                  onClick={async () => {
                    await adapter.revokeDevice(dev.deviceId);
                    await loadDevices();
                    showToast("info", `已移除 ${dev.deviceName}`);
                  }}
                  className="rounded-lg border border-line px-2.5 py-1 text-[11px] text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-400"
                >
                  移除
                </button>
              ) : null}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};

/* ======================== 2. Providers Management (Strict Own vs Shared Isolation!) ======================== */

const ProvidersManagementSection: React.FC = () => {
  const user = useAppStore((s) => s.user)!;
  const providers = useAppStore((s) => s.providers);
  const saveOwnProvider = useAppStore((s) => s.saveOwnProvider);
  const removeOwnProvider = useAppStore((s) => s.removeOwnProvider);
  const showToast = useAppStore((s) => s.showToast);

  const adapter = getActiveBackendAdapter();
  const ownProviders = providers.filter(
    (p): p is OwnProviderView => !p.isShared,
  );
  const sharedProviders = providers.filter(
    (p): p is SharedProviderView => p.isShared,
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ProviderKind>("openai_compatible");
  const [routeMode, setRouteMode] = useState<ProviderRouteMode>("vps_proxy");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [modelsText, setModelsText] = useState("gpt-5.4-mini:GPT-5.4 Mini");
  const [sharedWithMembers, setSharedWithMembers] = useState(false);
  const [sharedModelIds, setSharedModelIds] = useState<string[]>([]);
  const [testingId, setTestingId] = useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setKind("openai_compatible");
    setRouteMode("vps_proxy");
    setBaseUrl("https://api.openai.com/v1");
    setApiKeyInput("");
    setModelsText("gpt-5.4-mini:GPT-5.4 Mini");
    setSharedWithMembers(false);
    setSharedModelIds([]);
  };

  const loadIntoForm = (prov: OwnProviderView) => {
    setEditingId(prov.id);
    setName(prov.name);
    setKind(prov.kind);
    setRouteMode(prov.routeMode);
    setBaseUrl(prov.baseUrl ?? "");
    setApiKeyInput("");
    setModelsText(
      prov.models
        .map(
          (m) =>
            `${m.id}:${m.label}${m.supportsReasoning ? ":reasoning" : ""}${
              m.supportsVision ? ":vision" : ""
            }`,
        )
        .join("\n"),
    );
    setSharedWithMembers(prov.sharedWithMembers);
    setSharedModelIds(prov.sharedModelIds);
  };

  const parsedModelList = modelsText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(":");
      const id = (parts[0] ?? "").trim();
      const label = (parts[1] ?? id).trim();
      const flags = parts.slice(2).join(":");
      return {
        id,
        label,
        supportsVision: flags.includes("vision"),
        supportsNativeWebSearch: flags.includes("search"),
        supportsReasoning: flags.includes("reasoning"),
      };
    })
    .filter((m) => m.id.length > 0);

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (parsedModelList.length === 0) {
      showToast("error", "请至少填写 1 个模型");
      return;
    }

    const effectiveSharedIds =
      user.role === "admin" && routeMode === "vps_proxy" && sharedWithMembers
        ? sharedModelIds.filter((id) => parsedModelList.some((m) => m.id === id))
        : [];

    try {
      await saveOwnProvider(
        {
          ...(editingId ? { id: editingId } : {}),
          name: name.trim(),
          kind,
          routeMode,
          baseUrl: baseUrl.trim() ? baseUrl.trim() : null,
          // CONTRACT §1.2 & §3.1: NEVER include apiKey when routeMode === 'direct'!
          ...(routeMode === "vps_proxy" && apiKeyInput.trim()
            ? { apiKey: apiKeyInput.trim() }
            : {}),
          models: parsedModelList,
          sharedWithMembers:
            user.role === "admin" && routeMode === "vps_proxy"
              ? sharedWithMembers && effectiveSharedIds.length > 0
              : false,
          sharedModelIds: effectiveSharedIds,
        },
        routeMode === "direct" && apiKeyInput.trim()
          ? apiKeyInput.trim()
          : undefined,
      );
      const expectedOrigin =
        routeMode === "direct"
          ? resolveProviderUpstreamOrigin(kind, baseUrl.trim() || null)
          : null;
      const hadOriginInvalidation =
        routeMode === "direct" &&
        !apiKeyInput.trim() &&
        Boolean(editingId) &&
        !localDirectKeyVault.hasKey(user.id, editingId!, expectedOrigin);

      if (!hadOriginInvalidation) {
        showToast("success", "渠道已保存");
      }
      resetForm();
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "保存渠道失败");
    }
  };

  return (
    <div className="space-y-5">
      {/* Read-Only Shared Providers Section (Member View — Zero Secret / URL Exposure!) */}
      {sharedProviders.length > 0 ? (
        <section
          data-testid="shared-providers-readonly-section"
          className="rounded-xl border border-line/70 bg-canvas-subtle/55 p-4"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-ink">共享渠道</h3>
            <span className="inline-flex items-center gap-1 rounded-md bg-canvas-surface px-2 py-0.5 text-[10px] font-medium text-ink-muted ring-1 ring-inset ring-line/70">
              <Lock className="h-2.5 w-2.5" />
              <span>只读</span>
            </span>
          </div>
          <div className="mt-3 space-y-2">
            {sharedProviders.map((sp) => (
              <div
                key={sp.id}
                data-testid={`shared-provider-card-${sp.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line/70 bg-canvas-surface/80 px-3.5 py-2.5 text-xs"
              >
                <div>
                  <div className="font-medium text-ink">{sp.name}</div>
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {sp.models.map((m) => (
                      <span
                        key={m.id}
                        className="rounded-md bg-canvas-subtle px-2 py-0.5 font-mono text-[11px] text-ink-secondary"
                      >
                        {m.label}
                      </span>
                    ))}
                  </div>
                </div>
                <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                  共享
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Own Providers List */}
      <section className="space-y-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-xs font-medium text-ink">自有渠道</h3>
          <span className="text-[11px] text-ink-muted tabular-nums">
            {ownProviders.length}
          </span>
        </div>
        {ownProviders.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line/80 py-5 text-center text-xs text-ink-muted">
            暂无自有渠道
          </div>
        ) : (
          ownProviders.map((prov) => {
            const expectedOrigin =
              prov.routeMode === "direct"
                ? resolveProviderUpstreamOrigin(prov.kind, prov.baseUrl)
                : null;
            const localHint =
              prov.routeMode === "direct"
                ? localDirectKeyVault.getKeyHint(user.id, prov.id, expectedOrigin)
                : null;
            const keyStatus =
              prov.routeMode === "direct"
                ? localHint ?? "未配置密钥"
                : prov.hasApiKey
                  ? prov.apiKeyHint ?? "已配置"
                  : "未配置密钥";

            return (
              <div
                key={prov.id}
                data-testid={`own-provider-card-${prov.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line/80 bg-canvas-subtle/40 px-3.5 py-3 text-xs"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-ink">{prov.name}</span>
                    <span className="rounded bg-canvas-subtle px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">
                      {prov.kind}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        prov.routeMode === "vps_proxy"
                          ? "bg-accent-soft text-accent"
                          : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      }`}
                    >
                      {prov.routeMode === "vps_proxy"
                        ? "代理"
                        : hasPersistentSecureStorage()
                          ? "直连"
                          : "直连 · 临时"}
                    </span>
                    {prov.sharedWithMembers ? (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                        已共享 {prov.sharedModelIds.length}
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-[11px] text-ink-muted">
                    {prov.baseUrl ?? "官方默认"} · {keyStatus}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={testingId === prov.id}
                    onClick={async () => {
                      setTestingId(prov.id);
                      try {
                        const res = await adapter.testProvider(prov.id);
                        showToast(
                          res.ok ? "success" : "error",
                          res.ok
                            ? `连接正常 · ${res.latencyMs} ms`
                            : `连接失败：${res.message ?? res.errorCode}`,
                        );
                      } catch (err) {
                        showToast(
                          "error",
                          err instanceof Error ? err.message : "测试失败",
                        );
                      } finally {
                        setTestingId(null);
                      }
                    }}
                    className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
                  >
                    {testingId === prov.id ? "测试中…" : "测试"}
                  </button>
                  <button
                    type="button"
                    onClick={() => loadIntoForm(prov)}
                    className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeOwnProvider(prov.id)}
                    className="rounded-lg border border-line/80 bg-canvas-surface p-1 text-ink-muted transition-colors hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-500"
                    aria-label="删除渠道"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </section>

      {/* Create / Edit Own Provider Form */}
      <form
        onSubmit={(e) => void handleSaveProvider(e)}
        className="space-y-3.5 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4 text-xs"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-medium text-ink">
            {editingId ? "编辑渠道" : "添加渠道"}
          </h3>
          {editingId ? (
            <button
              type="button"
              onClick={resetForm}
              className="text-ink-muted hover:text-ink"
            >
              取消
            </button>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label
              htmlFor="provider-name-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              名称
            </label>
            <input
              id="provider-name-input"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="OpenRouter"
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="provider-kind-select"
              className="mb-1 block font-medium text-ink-secondary"
            >
              协议
            </label>
            <select
              id="provider-kind-select"
              value={kind}
              onChange={(e) => setKind(e.target.value as ProviderKind)}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink focus:border-accent focus:outline-none"
            >
              <option value="openai_compatible">OpenAI 兼容</option>
              <option value="gemini">Google Gemini</option>
              <option value="anthropic">Anthropic Claude</option>
              <option value="openrouter">OpenRouter</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="provider-route-mode-select"
              className="mb-1 block font-medium text-ink-secondary"
            >
              连接方式
            </label>
            <select
              id="provider-route-mode-select"
              value={routeMode}
              onChange={(e) => setRouteMode(e.target.value as ProviderRouteMode)}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink focus:border-accent focus:outline-none"
            >
              <option value="vps_proxy">服务端代理</option>
              <option value="direct">本机直连</option>
            </select>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="provider-base-url-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              Base URL
            </label>
            <input
              id="provider-base-url-input"
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="留空使用官方默认"
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink placeholder:font-sans placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
            />
            {routeMode === "direct" && !nativeBridge.isNativeTauri() ? (
              <p className="mt-1 text-[11px] text-ink-muted">
                网页端直连仅支持官方域名
              </p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="provider-apikey-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              API Key
            </label>
            <input
              id="provider-apikey-input"
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder={editingId ? "留空保持不变" : "sk-..."}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink placeholder:font-sans placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
            />
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label
              htmlFor="provider-models-textarea"
              className="font-medium text-ink-secondary"
            >
              模型
            </label>
            <span className="font-mono text-[10px] text-ink-muted">
              id:名称[:reasoning][:vision]
            </span>
          </div>
          <textarea
            id="provider-models-textarea"
            rows={3}
            value={modelsText}
            onChange={(e) => setModelsText(e.target.value)}
            className="w-full rounded-lg border border-line bg-canvas-surface p-2.5 font-mono text-ink focus:border-accent focus:outline-none"
          />
        </div>

        {/* Admin-only Fine-Grained Model Sharing (`vps_proxy` only!) */}
        {user.role === "admin" && routeMode === "vps_proxy" ? (
          <div className="space-y-2 rounded-lg border border-line/80 bg-canvas-surface p-3">
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium text-ink">
              <input
                type="checkbox"
                checked={sharedWithMembers}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSharedWithMembers(checked);
                  if (checked && sharedModelIds.length === 0 && parsedModelList[0]) {
                    setSharedModelIds([parsedModelList[0].id]);
                  }
                }}
              />
              <span>共享给成员</span>
            </label>

            {sharedWithMembers ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {parsedModelList.map((m) => {
                  const checked = sharedModelIds.includes(m.id);
                  return (
                    <label
                      key={m.id}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line px-2 py-1"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSharedModelIds((prev) => [...prev, m.id]);
                          } else {
                            setSharedModelIds((prev) =>
                              prev.filter((x) => x !== m.id),
                            );
                          }
                        }}
                      />
                      <span>{m.label}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        <button
          id="btn-save-provider"
          type="submit"
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 font-medium text-white transition-colors hover:bg-accent-hover"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>保存</span>
        </button>
      </form>
    </div>
  );
};

/* ======================== 3. Selection Presets & macOS Native Accessibility ======================== */

const SelectionPreferencesSection: React.FC = () => {
  const capabilities = useAppStore((s) => s.capabilities);
  const macPermissions = useAppStore((s) => s.macPermissions);
  const preferences = useAppStore((s) => s.sync.preferences);
  const updatePreferences = useAppStore((s) => s.updatePreferences);
  const showToast = useAppStore((s) => s.showToast);

  const [presets, setPresets] = useState<SelectionPreset[]>(
    () => preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS,
  );
  const [blacklistText, setBlacklistText] = useState(() =>
    (preferences?.macSelectionAppBlacklist ?? []).join("\n"),
  );
  const [triggerMode, setTriggerMode] = useState<"auto" | "modifier" | "shortcut">(
    "auto",
  );
  const [globalShortcut, setGlobalShortcut] = useState("CommandOrControl+Shift+Space");

  const savePresets = async (next: SelectionPreset[]) => {
    const ordered = next.map((p, idx) => ({ ...p, order: idx }));
    setPresets(ordered);
    await updatePreferences({ selectionPresets: ordered });
    showToast("success", "预设已保存");
  };

  const applyMacNativeConfig = async () => {
    const appBlacklist = blacklistText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    await updatePreferences({ macSelectionAppBlacklist: appBlacklist });
    await nativeBridge.setMacSelectionConfig({
      enabled: preferences?.macSelectionToolbarEnabled ?? true,
      triggerMode,
      modifierKey: triggerMode === "modifier" ? "option" : null,
      globalShortcut: triggerMode === "shortcut" ? globalShortcut : null,
      minChars: 2,
      autoHideMs: 8000,
      appBlacklist,
    });
    showToast("success", "划词设置已保存");
  };

  return (
    <div className="space-y-5 text-xs">
      {/* macOS Accessibility Permission Section (ONLY when supportsAccessibilityPermission === true!) */}
      {capabilities.supportsAccessibilityPermission ? (
        <section
          data-testid="mac-accessibility-section"
          className="space-y-3.5 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium text-ink">划词权限</h3>
            {macPermissions.accessibility === "granted" ? (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/15 px-2.5 py-1 font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>已授权</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void nativeBridge.openMacAccessibilitySettings()}
                className="rounded-lg bg-amber-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-amber-700"
              >
                前往授权
              </button>
            )}
          </div>

          <div className="grid gap-3 border-t border-line/60 pt-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-ink-secondary">
                触发方式
              </label>
              <select
                value={triggerMode}
                onChange={(e) =>
                  setTriggerMode(e.target.value as "auto" | "modifier" | "shortcut")
                }
                className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink focus:border-accent focus:outline-none"
              >
                <option value="auto">选中自动弹出</option>
                <option value="modifier">按住 Option 选中</option>
                <option value="shortcut">仅快捷键</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-ink-secondary">
                快捷键
              </label>
              <input
                type="text"
                value={globalShortcut}
                onChange={(e) => setGlobalShortcut(e.target.value)}
                className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink focus:border-accent focus:outline-none"
              />
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="font-medium text-ink-secondary">排除应用</label>
              <span className="text-[10px] text-ink-muted">Bundle ID，每行一个</span>
            </div>
            <textarea
              rows={3}
              value={blacklistText}
              onChange={(e) => setBlacklistText(e.target.value)}
              placeholder="com.apple.Terminal"
              className="w-full rounded-lg border border-line bg-canvas-surface p-2 font-mono text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
            />
          </div>

          <button
            type="button"
            onClick={() => void applyMacNativeConfig()}
            className="rounded-lg bg-accent px-3.5 py-1.5 font-medium text-white transition-colors hover:bg-accent-hover"
          >
            应用
          </button>
        </section>
      ) : null}

      {/* Custom Selection Action Presets */}
      <section className="space-y-3 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <div className="flex items-center justify-between">
          <h3 className="font-medium text-ink">划词预设</h3>
          <button
            type="button"
            onClick={() => {
              const next: SelectionPreset[] = [
                ...presets,
                {
                  id: `custom-${Math.random().toString(36).slice(2, 6)}`,
                  label: "润色",
                  icon: "✨",
                  systemPrompt: "请将用户选中的文本润色得更加自然、专业、简洁。",
                  providerId: null,
                  modelId: null,
                  order: presets.length,
                },
              ];
              void savePresets(next);
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增</span>
          </button>
        </div>

        <div className="space-y-2">
          {presets.map((p, idx) => (
            <div
              key={p.id}
              className="space-y-2 rounded-xl border border-line/80 bg-canvas-surface p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    aria-label="图标"
                    value={p.icon}
                    onChange={(e) => {
                      const copy = [...presets];
                      copy[idx] = { ...p, icon: e.target.value.slice(0, 4) };
                      setPresets(copy);
                    }}
                    className="w-10 rounded-md border border-line bg-canvas px-1.5 py-1 text-center focus:border-accent focus:outline-none"
                  />
                  <input
                    type="text"
                    aria-label="名称"
                    value={p.label}
                    onChange={(e) => {
                      const copy = [...presets];
                      copy[idx] = { ...p, label: e.target.value.slice(0, 24) };
                      setPresets(copy);
                    }}
                    className="w-28 rounded-md border border-line bg-canvas px-2 py-1 font-medium text-ink focus:border-accent focus:outline-none"
                  />
                </div>
                <div className="flex items-center gap-1">
                  {idx > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        const copy = [...presets];
                        [copy[idx - 1], copy[idx]] = [copy[idx]!, copy[idx - 1]!];
                        void savePresets(copy);
                      }}
                      className="rounded-md border border-line px-2 py-0.5 text-ink-secondary transition-colors hover:text-ink"
                    >
                      上移
                    </button>
                  ) : null}
                  {presets.length > 1 ? (
                    <button
                      type="button"
                      onClick={() =>
                        void savePresets(presets.filter((item) => item.id !== p.id))
                      }
                      className="rounded-md border border-line px-2 py-0.5 text-red-500 transition-colors hover:bg-red-500/10"
                    >
                      删除
                    </button>
                  ) : null}
                </div>
              </div>
              <textarea
                rows={2}
                aria-label="提示词"
                value={p.systemPrompt}
                onChange={(e) => {
                  const copy = [...presets];
                  copy[idx] = { ...p, systemPrompt: e.target.value };
                  setPresets(copy);
                }}
                className="w-full rounded-lg border border-line bg-canvas p-2 text-ink-secondary focus:border-accent focus:outline-none"
              />
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void savePresets(presets)}
          className="rounded-lg border border-accent/40 bg-accent-soft px-3.5 py-1.5 font-medium text-accent transition-colors hover:bg-accent hover:text-white"
        >
          保存预设
        </button>
      </section>
    </div>
  );
};

/* ======================== 4. Admin Console (Invites, Family Members + accessKeyOnce, Backup) ======================== */

const AdminConsoleSection: React.FC = () => {
  const showToast = useAppStore((s) => s.showToast);
  const adapter = getActiveBackendAdapter();

  const [invites, setInvites] = useState<InviteView[]>([]);
  const [members, setMembers] = useState<User[]>([]);
  const [inviteNote, setInviteNote] = useState("");
  const [memberName, setMemberName] = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [oneTimeKeyModal, setOneTimeKeyModal] = useState<{
    displayName: string;
    accessKeyOnce: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);

  const reloadAdminData = async () => {
    const [invList, memList] = await Promise.all([
      adapter.listInvites(),
      adapter.listMembers(),
    ]);
    setInvites(invList);
    setMembers(memList);
  };

  useEffect(() => {
    void reloadAdminData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberName.trim()) return;
    try {
      const created = await adapter.createMember({
        displayName: memberName.trim(),
        email: memberEmail.trim() ? memberEmail.trim() : null,
      });
      setMemberName("");
      setMemberEmail("");
      setOneTimeKeyModal({
        displayName: created.user.displayName,
        accessKeyOnce: created.accessKeyOnce,
      });
      await reloadAdminData();
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "创建成员失败");
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {/* One-Time Access Key Display Banner (`accessKeyOnce`) */}
      {oneTimeKeyModal ? (
        <div
          data-testid="access-key-once-modal"
          role="alert"
          className="space-y-2.5 rounded-xl border border-amber-500/45 bg-amber-500/[0.08] p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="font-medium text-ink">
                {oneTimeKeyModal.displayName} · Access Key
              </div>
              <div className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-300">
                仅显示一次，请立即复制
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOneTimeKeyModal(null)}
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              我已妥善保存
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-lg border border-line bg-canvas-surface px-3 py-2 font-mono text-xs text-ink">
              {oneTimeKeyModal.accessKeyOnce}
            </code>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(oneTimeKeyModal.accessKeyOnce);
                setCopiedKey(true);
                setTimeout(() => setCopiedKey(false), 1800);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent px-3 py-2 font-medium text-white transition-colors hover:bg-accent-hover"
            >
              {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copiedKey ? "已复制" : "复制"}</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Create Family Sub-Account */}
      <section className="space-y-3 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <h3 className="font-medium text-ink">成员</h3>
        <form
          onSubmit={(e) => void handleCreateMember(e)}
          className="flex flex-wrap gap-2"
        >
          <input
            id="admin-member-name-input"
            type="text"
            required
            value={memberName}
            onChange={(e) => setMemberName(e.target.value)}
            placeholder="昵称"
            className="rounded-lg border border-line bg-canvas-surface px-3 py-1.5 text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
          />
          <input
            type="email"
            value={memberEmail}
            onChange={(e) => setMemberEmail(e.target.value)}
            placeholder="邮箱（选填）"
            className="rounded-lg border border-line bg-canvas-surface px-3 py-1.5 text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
          />
          <button
            id="btn-create-member"
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>创建成员</span>
          </button>
        </form>

        <div className="divide-y divide-line/60 pt-1">
          {members.map((m) => (
            <div
              key={m.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5"
            >
              <div className="flex items-center gap-1.5">
                <span className="font-medium text-ink">{m.displayName}</span>
                <span className="rounded bg-canvas-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary">
                  {m.role === "admin" ? "管理员" : "成员"}
                </span>
                {m.disabled ? (
                  <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-500">
                    已停用
                  </span>
                ) : null}
              </div>

              {m.role !== "admin" ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      const rotated = await adapter.rotateMemberKey(m.id);
                      setOneTimeKeyModal({
                        displayName: rotated.user.displayName,
                        accessKeyOnce: rotated.accessKeyOnce,
                      });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>重置密钥</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await adapter.setMemberDisabled(m.id, !m.disabled);
                      await reloadAdminData();
                    }}
                    className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-red-500 transition-colors hover:bg-red-500/10"
                  >
                    {m.disabled ? "启用" : "停用"}
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      {/* Invite Codes */}
      <section className="space-y-3 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium text-ink">邀请码</h3>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
              placeholder="备注（选填）"
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
            />
            <button
              id="btn-create-invite"
              type="button"
              onClick={async () => {
                await adapter.createInvite({
                  note: inviteNote,
                  maxUses: 3,
                  expiresInHours: 72,
                });
                await reloadAdminData();
                showToast("success", "已生成邀请码");
              }}
              className="rounded-lg bg-accent px-3 py-1.5 font-medium text-white transition-colors hover:bg-accent-hover"
            >
              生成
            </button>
          </div>
        </div>

        <div className="divide-y divide-line/60">
          {invites.map((inv) => (
            <div
              key={inv.id}
              className="flex items-center justify-between py-2"
            >
              <div>
                <code className="font-mono font-medium text-ink">{inv.code}</code>
                <span className="ml-2 text-ink-muted tabular-nums">
                  {inv.note ? `${inv.note} · ` : ""}
                  {inv.usedCount}/{inv.maxUses}
                </span>
              </div>
              {inv.revokedAt ? (
                <span className="text-ink-muted">已作废</span>
              ) : (
                <button
                  type="button"
                  onClick={async () => {
                    await adapter.revokeInvite(inv.id);
                    await reloadAdminData();
                  }}
                  className="text-red-500 hover:underline"
                >
                  作废
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Manual R2 Encrypted Snapshot Backup */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line/80 bg-canvas-subtle/40 p-4">
        <div>
          <h3 className="font-medium text-ink">数据备份</h3>
          <p className="mt-0.5 text-[11px] text-ink-muted">每 6 小时自动备份</p>
        </div>
        <button
          id="btn-trigger-r2-backup"
          type="button"
          disabled={backupBusy}
          onClick={async () => {
            setBackupBusy(true);
            try {
              const res = await adapter.triggerBackup();
              const kb = (res.sizeBytes / 1024).toFixed(1);
              showToast("success", `备份完成（${kb} KB）`);
            } catch (err) {
              showToast("error", err instanceof Error ? err.message : "备份失败");
            } finally {
              setBackupBusy(false);
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
        >
          {backupBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <DatabaseBackup className="h-3.5 w-3.5" />
          )}
          <span>立即备份</span>
        </button>
      </section>
    </div>
  );
};
