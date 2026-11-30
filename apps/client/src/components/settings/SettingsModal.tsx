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
  LogOut,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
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
      aria-label="OmniSpark 设置与管理"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSettings();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-6 backdrop-blur-[2px]"
    >
      <div className="flex h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-line bg-canvas-surface shadow-floating sm:flex-row">
        {/* Left Navigation */}
        <nav className="flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-canvas-subtle/60 p-3 sm:w-52 sm:flex-col sm:border-b-0 sm:border-r">
          <div className="hidden px-2.5 pt-1 pb-3 text-xs font-semibold tracking-tight text-ink sm:block">
            偏好与管理中心
          </div>

          <TabNavItem
            active={tab === "account"}
            onClick={() => setTab("account")}
            icon={<Laptop className="h-4 w-4" />}
            label="账户与设备配对"
          />

          <TabNavItem
            active={tab === "providers"}
            onClick={() => setTab("providers")}
            icon={<Sparkles className="h-4 w-4" />}
            label="模型与渠道"
          />

          {/* Non-Goal Guard: Hide global selection settings when supportsGlobalSelection === false (e.g. iOS SideStore!) */}
          {capabilities.supportsGlobalSelection ? (
            <TabNavItem
              active={tab === "selection"}
              onClick={() => setTab("selection")}
              icon={<Shield className="h-4 w-4" />}
              label="划词与快捷键"
            />
          ) : null}

          {user.role === "admin" ? (
            <TabNavItem
              active={tab === "admin"}
              onClick={() => setTab("admin")}
              icon={<Users className="h-4 w-4" />}
              label="亲友与系统管理"
            />
          ) : null}
        </nav>

        {/* Right Content Area */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center justify-between border-b border-line px-5 py-3.5">
            <h2 className="text-sm font-semibold text-ink">
              {tab === "account"
                ? "通用外观、配对新设备与活跃会话"
                : tab === "providers"
                  ? "自有模型渠道与管理员共享模型"
                  : tab === "selection"
                    ? "全局划词预设与 macOS 原生设置"
                    : "管理员控制台（邀请码 / 亲友子号 / R2 快照）"}
            </h2>
            <button
              id="btn-close-settings"
              type="button"
              onClick={closeSettings}
              className="rounded-lg p-1.5 text-ink-muted hover:bg-canvas-subtle hover:text-ink"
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
    className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium transition-colors ${
      active
        ? "bg-canvas-surface text-accent shadow-sm"
        : "text-ink-secondary hover:bg-canvas-surface/60 hover:text-ink"
    }`}
  >
    {icon}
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
      setPairError("请输入 6 位大写字母数字配对码（例如示例码 PAIR88）");
      return;
    }
    setPairBusy(true);
    try {
      // CONTRACT §2.3: Always preview BEFORE decision!
      const preview = await adapter.previewDeviceCode({ userCode: cleaned });
      setPreviewInfo(preview);
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "预览配对设备失败");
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
          ? `已批准设备「${previewInfo.deviceName}」登录`
          : `已拒绝设备「${previewInfo.deviceName}」的配对请求`,
      );
    } catch (err) {
      setPairError(err instanceof Error ? err.message : "提交审批结果失败");
    } finally {
      setPairBusy(false);
    }
  };

  const currentTheme = preferences?.theme ?? "system";

  return (
    <div className="space-y-6">
      {/* Theme Selector */}
      <section className="rounded-xl border border-line bg-canvas p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xs font-semibold text-ink">界面主题外观</h3>
            <p className="mt-0.5 text-xs text-ink-secondary">
              支持跟随系统亮暗切换，并通过同步引擎跨设备一致生效
            </p>
          </div>
          <div className="inline-flex rounded-xl border border-line bg-canvas-subtle p-1 text-xs font-medium">
            {(
              [
                { id: "system", label: "跟随系统" },
                { id: "light", label: "浅色通透" },
                { id: "dark", label: "深邃暗色" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => void updatePreferences({ theme: opt.id })}
                className={`rounded-lg px-3 py-1.5 transition-colors ${
                  currentTheme === opt.id
                    ? "bg-canvas-surface text-ink shadow-sm"
                    : "text-ink-secondary hover:text-ink"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Pair New Device (`POST /api/auth/device/preview` -> `POST /api/auth/device/decision`) */}
      <section className="rounded-xl border border-line bg-canvas p-4">
        <h3 className="text-xs font-semibold text-ink">
          配对新设备（6 位配对码预检与显式审批）
        </h3>
        <p className="mt-1 text-xs text-ink-secondary">
          在手机端点击「获取 6 位配对码」后输入至此（Mock 模式可直接输入预置码{" "}
          <code className="rounded bg-canvas-subtle px-1 font-mono">PAIR88</code>{" "}
          体验预检详情）。
        </p>

        <form onSubmit={(e) => void handlePreviewCode(e)} className="mt-3 flex gap-2">
          <input
            id="settings-device-pair-input"
            type="text"
            maxLength={6}
            value={pairCodeInput}
            onChange={(e) => setPairCodeInput(e.target.value.toUpperCase())}
            placeholder="输入 6 位码，如 PAIR88"
            className="w-48 rounded-xl border border-line bg-canvas-surface px-3 py-1.5 font-mono text-sm tracking-widest uppercase text-ink focus:border-accent focus:outline-none"
          />
          <button
            id="btn-preview-device-code"
            type="submit"
            disabled={pairBusy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {pairBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            <span>核验设备信息</span>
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
            className="mt-3.5 rounded-xl border border-accent/40 bg-accent-soft/50 p-3.5 text-xs"
          >
            <div className="font-semibold text-ink">
              请确认以下待配对设备是否由你本人发起：
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-y-1.5 text-ink-secondary">
              <dt>设备名称：</dt>
              <dd className="font-medium text-ink">{previewInfo.deviceName}</dd>
              <dt>运行平台：</dt>
              <dd className="font-mono uppercase text-ink">{previewInfo.platform}</dd>
              <dt>来源 IP 提示：</dt>
              <dd className="font-mono text-ink">
                {previewInfo.requestedIpHint ?? "未知"}
              </dd>
              <dt>短码有效至：</dt>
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
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 font-medium text-white hover:bg-emerald-700"
              >
                确认批准登录
              </button>
              <button
                id="btn-deny-device"
                type="button"
                disabled={pairBusy}
                onClick={() => void handleDecision("deny")}
                className="rounded-lg border border-red-500/40 px-3.5 py-1.5 font-medium text-red-600 hover:bg-red-500/10 dark:text-red-400"
              >
                拒绝请求
              </button>
            </div>
          </div>
        ) : null}
      </section>

      {/* Active Device Sessions & Logout */}
      <section className="rounded-xl border border-line bg-canvas p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-xs font-semibold text-ink">
              活跃设备会话（{user.email ?? user.displayName}）
            </h3>
            <p className="mt-0.5 text-xs text-ink-secondary">
              吊销任意设备将立即断开其 WebSocket 并中止进行中的流
            </p>
          </div>
          <button
            id="btn-logout-all-local"
            type="button"
            onClick={() => void logoutAndPurge()}
            className="inline-flex items-center gap-1 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-600 hover:bg-red-500/20 dark:text-red-400"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>退出并清空本地缓存</span>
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
                  <div className="font-medium text-ink">
                    {dev.deviceName}{" "}
                    {dev.current ? (
                      <span className="ml-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                        本机
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    {dev.platform.toUpperCase()} · 最近活跃{" "}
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
                    showToast("info", `已吊销设备 ${dev.deviceName}`);
                  }}
                  className="rounded-lg border border-line px-2.5 py-1 text-[11px] text-red-600 hover:bg-red-500/10 dark:text-red-400"
                >
                  吊销会话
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
      showToast("error", "请至少填写 1 个模型 ID");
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
        showToast(
          "success",
          routeMode === "direct"
            ? hasPersistentSecureStorage()
              ? "直连渠道已保存（API Key 已绑定上游域名并存入 OS 安全存储，未上传服务器）"
              : "直连渠道已保存（未接入 OS 钥匙串，API Key 仅内存暂存且已绑定上游域名，不写入 localStorage）"
            : "VPS 代理渠道已加密保存并同步",
        );
      }
      resetForm();
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : "保存渠道失败");
    }
  };

  return (
    <div className="space-y-6">
      {/* Read-Only Shared Providers Section (Member View — Zero Secret / URL Exposure!) */}
      {sharedProviders.length > 0 ? (
        <section
          data-testid="shared-providers-readonly-section"
          className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-4"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-800 dark:text-emerald-300">
            <ShieldCheck className="h-4 w-4" />
            <span>管理员共享渠道（只读托管 · 免配 Key 免梯直享）</span>
          </div>
          <p className="mt-1 text-xs text-ink-secondary">
            以下模型由管理员通过服务端加密代理授权共享，客户端仅展示可用模型列表，物理隔离任何密钥与上游地址。
          </p>
          <div className="mt-3 space-y-2">
            {sharedProviders.map((sp) => (
              <div
                key={sp.id}
                data-testid={`shared-provider-card-${sp.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas-surface px-3.5 py-2.5 text-xs"
              >
                <div>
                  <div className="font-semibold text-ink">{sp.name}</div>
                  <div className="mt-1 flex flex-wrap gap-1">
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
                <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                  只读 · VPS 安全代调
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Own Providers List */}
      <section className="space-y-2.5">
        <h3 className="text-xs font-semibold text-ink">
          我的自有渠道（{ownProviders.length}）
        </h3>
        {ownProviders.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line p-4 text-center text-xs text-ink-muted">
            尚未添加个人自有渠道，可在下方表单创建 VPS 免梯代理渠道或本机直连渠道。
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

            return (
              <div
                key={prov.id}
                data-testid={`own-provider-card-${prov.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas p-3.5 text-xs"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-ink">{prov.name}</span>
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
                        ? "VPS 加密代理"
                        : hasPersistentSecureStorage()
                          ? "本机直连 (OS 钥匙串)"
                          : "本机直连 (仅内存暂存)"}
                    </span>
                    {prov.sharedWithMembers ? (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                        已共享 {prov.sharedModelIds.length} 个模型给亲友
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[11px] text-ink-muted">
                    地址：{prov.baseUrl ?? "官方默认"} · 密钥状态：
                    {prov.routeMode === "direct"
                      ? localHint
                        ? `本机已存 (${localHint})`
                        : "本机未配置"
                      : prov.hasApiKey
                        ? `VPS 已加密托管 (${prov.apiKeyHint ?? "已配置"})`
                        : "未配置"}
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
                            ? `连通测试成功 (${res.latencyMs} ms)`
                            : `测试未通过: ${res.message ?? res.errorCode}`,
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
                    className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink-secondary hover:text-ink"
                  >
                    {testingId === prov.id ? "探测中…" : "测试连通"}
                  </button>
                  <button
                    type="button"
                    onClick={() => loadIntoForm(prov)}
                    className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink-secondary hover:text-ink"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeOwnProvider(prov.id)}
                    className="rounded-lg border border-line bg-canvas-surface p-1 text-red-500 hover:bg-red-500/10"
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
        className="space-y-3.5 rounded-xl border border-line bg-canvas p-4 text-xs"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-ink">
            {editingId ? "编辑渠道配置" : "新增自有模型渠道"}
          </h3>
          {editingId ? (
            <button
              type="button"
              onClick={resetForm}
              className="text-ink-muted hover:text-ink"
            >
              取消编辑
            </button>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label
              htmlFor="provider-name-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              渠道名称
            </label>
            <input
              id="provider-name-input"
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：OpenRouter 主力"
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink"
            />
          </div>

          <div>
            <label
              htmlFor="provider-kind-select"
              className="mb-1 block font-medium text-ink-secondary"
            >
              协议适配器类型
            </label>
            <select
              id="provider-kind-select"
              value={kind}
              onChange={(e) => setKind(e.target.value as ProviderKind)}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink"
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
              路由与密钥托管模式
            </label>
            <select
              id="provider-route-mode-select"
              value={routeMode}
              onChange={(e) => setRouteMode(e.target.value as ProviderRouteMode)}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink"
            >
              <option value="vps_proxy">vps_proxy（VPS 免梯加密托管）</option>
              <option value="direct">direct（纯本机直连 · Key 不上传）</option>
            </select>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="provider-base-url-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              上游 Base URL（留空使用官方默认）
            </label>
            <input
              id="provider-base-url-input"
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink"
            />
            {routeMode === "direct" && !nativeBridge.isNativeTauri() ? (
              <p className="mt-1 text-[11px] text-ink-muted">
                Web 构建受严格 CSP 保护，直连仅支持官方域名（OpenAI / Gemini / Anthropic / OpenRouter）；自定义网关请改选 vps_proxy。
              </p>
            ) : null}
          </div>

          <div>
            <label
              htmlFor="provider-apikey-input"
              className="mb-1 block font-medium text-ink-secondary"
            >
              {routeMode === "direct"
                ? "本机直连 API Key（仅存本机，绝不上传服务端）"
                : "API Key（由 VPS AES-256-GCM 加密托管）"}
            </label>
            <input
              id="provider-apikey-input"
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder={editingId ? "留空则保持原密钥不变" : "sk-..."}
              className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink"
            />
          </div>
        </div>

        <div>
          <label
            htmlFor="provider-models-textarea"
            className="mb-1 block font-medium text-ink-secondary"
          >
            模型列表（每行一个，格式：`modelId:显示名称[:reasoning][:vision]`）
          </label>
          <textarea
            id="provider-models-textarea"
            rows={3}
            value={modelsText}
            onChange={(e) => setModelsText(e.target.value)}
            className="w-full rounded-lg border border-line bg-canvas-surface p-2.5 font-mono text-ink"
          />
        </div>

        {/* Admin-only Fine-Grained Model Sharing (`vps_proxy` only!) */}
        {user.role === "admin" && routeMode === "vps_proxy" ? (
          <div className="rounded-xl border border-line bg-canvas-surface p-3 space-y-2">
            <label className="inline-flex items-center gap-2 font-medium text-ink cursor-pointer">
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
              <span>将此 VPS 代理渠道安全共享给亲友子号（不暴露 Key 与 BaseURL）</span>
            </label>

            {sharedWithMembers ? (
              <div className="flex flex-wrap gap-2 pt-1">
                {parsedModelList.map((m) => {
                  const checked = sharedModelIds.includes(m.id);
                  return (
                    <label
                      key={m.id}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line px-2.5 py-1 cursor-pointer"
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
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 font-semibold text-white hover:bg-accent-hover"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{editingId ? "保存渠道修改" : "保存并启用渠道"}</span>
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
    showToast("success", "划词动作预设已同步更新");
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
    showToast("success", "macOS 划词触发规则与黑名单已应用");
  };

  return (
    <div className="space-y-6 text-xs">
      {/* macOS Accessibility Permission Section (ONLY when supportsAccessibilityPermission === true!) */}
      {capabilities.supportsAccessibilityPermission ? (
        <section
          data-testid="mac-accessibility-section"
          className="rounded-xl border border-line bg-canvas p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-semibold text-ink">
                macOS 辅助功能权限与无焦点划词条
              </h3>
              <p className="mt-0.5 text-ink-secondary">
                用于监听鼠标选区自动浮现胶囊工具条（安全密码框自动跳过，固定证书签名升级免重授）
              </p>
            </div>
            {macPermissions.accessibility === "granted" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-3 py-1 font-medium text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>辅助功能已授权</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => void nativeBridge.openMacAccessibilitySettings()}
                className="rounded-xl bg-amber-600 px-3 py-1.5 font-medium text-white hover:bg-amber-700"
              >
                前往系统设置授予权限
              </button>
            )}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 pt-2 border-t border-line/60">
            <div>
              <label className="mb-1 block font-medium text-ink-secondary">
                划词弹出触发方式
              </label>
              <select
                value={triggerMode}
                onChange={(e) =>
                  setTriggerMode(e.target.value as "auto" | "modifier" | "shortcut")
                }
                className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 text-ink"
              >
                <option value="auto">鼠标选中文字自动浮现</option>
                <option value="modifier">按住 Option 键划词时浮现</option>
                <option value="shortcut">仅全局快捷键触发</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block font-medium text-ink-secondary">
                全局划词快捷键
              </label>
              <input
                type="text"
                value={globalShortcut}
                onChange={(e) => setGlobalShortcut(e.target.value)}
                className="w-full rounded-lg border border-line bg-canvas-surface px-2.5 py-1.5 font-mono text-ink"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block font-medium text-ink-secondary">
              不触发划词条的应用 Bundle ID 黑名单（每行一个，默认排除终端与密码管理器）
            </label>
            <textarea
              rows={3}
              value={blacklistText}
              onChange={(e) => setBlacklistText(e.target.value)}
              className="w-full rounded-lg border border-line bg-canvas-surface p-2 font-mono text-ink"
            />
          </div>

          <button
            type="button"
            onClick={() => void applyMacNativeConfig()}
            className="rounded-xl bg-accent px-3.5 py-1.5 font-medium text-white hover:bg-accent-hover"
          >
            应用 macOS 划词配置
          </button>
        </section>
      ) : null}

      {/* Custom Selection Action Presets */}
      <section className="rounded-xl border border-line bg-canvas p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="font-semibold text-ink">自定义划词预设动作</h3>
            <p className="mt-0.5 text-ink-secondary">
              配置胶囊工具条与 Android 半屏卡的快捷提示词动作
            </p>
          </div>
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
            className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 font-medium text-white hover:bg-accent-hover"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新增预设</span>
          </button>
        </div>

        <div className="space-y-2">
          {presets.map((p, idx) => (
            <div
              key={p.id}
              className="rounded-xl border border-line bg-canvas-surface p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={p.icon}
                    onChange={(e) => {
                      const copy = [...presets];
                      copy[idx] = { ...p, icon: e.target.value.slice(0, 4) };
                      setPresets(copy);
                    }}
                    className="w-10 rounded border border-line bg-canvas px-1.5 py-1 text-center"
                  />
                  <input
                    type="text"
                    value={p.label}
                    onChange={(e) => {
                      const copy = [...presets];
                      copy[idx] = { ...p, label: e.target.value.slice(0, 24) };
                      setPresets(copy);
                    }}
                    className="w-28 rounded border border-line bg-canvas px-2 py-1 font-medium text-ink"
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
                      className="rounded border border-line px-2 py-0.5 text-ink-secondary hover:text-ink"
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
                      className="rounded border border-line px-2 py-0.5 text-red-500"
                    >
                      删除
                    </button>
                  ) : null}
                </div>
              </div>
              <textarea
                rows={2}
                value={p.systemPrompt}
                onChange={(e) => {
                  const copy = [...presets];
                  copy[idx] = { ...p, systemPrompt: e.target.value };
                  setPresets(copy);
                }}
                className="w-full rounded-lg border border-line bg-canvas p-2 text-ink-secondary"
              />
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={() => void savePresets(presets)}
          className="rounded-xl border border-accent bg-accent-soft px-3.5 py-1.5 font-semibold text-accent hover:bg-accent hover:text-white"
        >
          保存全部预设提示词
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
  const [inviteNote, setInviteNote] = useState("亲友设备注册");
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
      showToast("error", err instanceof Error ? err.message : "创建子账号失败");
    }
  };

  return (
    <div className="space-y-6 text-xs">
      {/* One-Time Access Key Display Banner (`accessKeyOnce`) */}
      {oneTimeKeyModal ? (
        <div
          data-testid="access-key-once-modal"
          role="alert"
          className="rounded-2xl border-2 border-amber-500/60 bg-amber-500/10 p-4 space-y-2.5"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-amber-900 dark:text-amber-200">
              ⚠️ 请立即复制「{oneTimeKeyModal.displayName}」的专属 Access Key（仅此一次明文展示！）
            </span>
            <button
              type="button"
              onClick={() => setOneTimeKeyModal(null)}
              className="text-ink-muted hover:text-ink"
            >
              我已妥善保存
            </button>
          </div>
          <p className="text-ink-secondary">
            服务端仅以带 Pepper 的 HMAC-SHA256 哈希落盘，关闭后将永远无法再次查看明文。
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 overflow-x-auto rounded-xl border border-line bg-canvas-surface px-3 py-2 font-mono text-xs text-ink">
              {oneTimeKeyModal.accessKeyOnce}
            </code>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(oneTimeKeyModal.accessKeyOnce);
                setCopiedKey(true);
                setTimeout(() => setCopiedKey(false), 1800);
              }}
              className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-accent px-3 py-2 font-medium text-white"
            >
              {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copiedKey ? "已复制" : "复制密钥"}</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Create Family Sub-Account */}
      <section className="rounded-xl border border-line bg-canvas p-4 space-y-3">
        <h3 className="font-semibold text-ink">亲友子账号管理与高熵密钥签发</h3>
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
            placeholder="亲友昵称（如：老爸 / 小满）"
            className="rounded-lg border border-line bg-canvas-surface px-3 py-1.5 text-ink"
          />
          <input
            type="email"
            value={memberEmail}
            onChange={(e) => setMemberEmail(e.target.value)}
            placeholder="可选绑定邮箱"
            className="rounded-lg border border-line bg-canvas-surface px-3 py-1.5 text-ink"
          />
          <button
            id="btn-create-member"
            type="submit"
            className="inline-flex items-center gap-1 rounded-xl bg-accent px-3.5 py-1.5 font-medium text-white hover:bg-accent-hover"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>创建子号并生成一次性密钥</span>
          </button>
        </form>

        <div className="divide-y divide-line/60 pt-2">
          {members.map((m) => (
            <div
              key={m.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5"
            >
              <div>
                <span className="font-medium text-ink">{m.displayName}</span>
                <span className="ml-2 rounded bg-canvas-subtle px-1.5 py-0.5 text-[10px] text-ink-secondary">
                  {m.role}
                </span>
                {m.disabled ? (
                  <span className="ml-1.5 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-500">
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
                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink-secondary hover:text-ink"
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>轮换密钥</span>
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await adapter.setMemberDisabled(m.id, !m.disabled);
                      await reloadAdminData();
                    }}
                    className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-red-500 hover:bg-red-500/10"
                  >
                    {m.disabled ? "恢复启用" : "停用账号"}
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      {/* Invite Codes */}
      <section className="rounded-xl border border-line bg-canvas p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">OAuth 受邀注册邀请码</h3>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
              placeholder="备注说明"
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink"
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
                showToast("success", "已签发新的邀请码");
              }}
              className="rounded-xl bg-accent px-3 py-1.5 font-medium text-white hover:bg-accent-hover"
            >
              签发邀请码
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
                <code className="font-mono font-semibold text-ink">{inv.code}</code>
                <span className="ml-2 text-ink-muted">
                  {inv.note} · 已用 {inv.usedCount}/{inv.maxUses}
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
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas p-4">
        <div>
          <h3 className="font-semibold text-ink">Cloudflare R2 加密数据库快照备份</h3>
          <p className="mt-0.5 text-ink-secondary">
            除每 6 小时自动快照外，可随时手动触发 SQLite 在线一致性快照并 AES-256-GCM 加密上传 R2
          </p>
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
              showToast("success", `R2 快照备份已完成：${res.key}（${kb} KiB）`);
            } catch (err) {
              showToast("error", err instanceof Error ? err.message : "备份触发失败");
            } finally {
              setBackupBusy(false);
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {backupBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <DatabaseBackup className="h-3.5 w-3.5" />
          )}
          <span>立即触发 R2 备份</span>
        </button>
      </section>
    </div>
  );
};
