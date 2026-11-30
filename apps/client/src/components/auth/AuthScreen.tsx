import {
  CheckCircle2,
  KeyRound,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  XCircle,
} from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import {
  OmniSparkHttpError,
  mockBackendInstance,
} from "../../services/index.js";
import { getActiveBackendAdapter, useAppStore } from "../../store/app-store.js";

type AuthTab = "oauth" | "access_key" | "device_code";

export const AuthScreen: React.FC = () => {
  const startOAuthLogin = useAppStore((s) => s.startOAuthLogin);
  const loginWithAccessKey = useAppStore((s) => s.loginWithAccessKey);
  const completeAuthenticatedSession = useAppStore(
    (s) => s.completeAuthenticatedSession,
  );
  const switchMockAccountRole = useAppStore((s) => s.switchMockAccountRole);
  const capabilities = useAppStore((s) => s.capabilities);

  const adapter = getActiveBackendAdapter();
  const allowDeviceCodeLogin = capabilities.platform !== "web";
  const [tab, setTab] = useState<AuthTab>("oauth");
  const [inviteCode, setInviteCode] = useState("");
  const [accessKey, setAccessKey] = useState("");
  const [deviceName, setDeviceName] = useState(
    `${capabilities.platform.toUpperCase()} 设备`,
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // 6-digit device code state (native platforms only — API.md §4 & §8)
  const [pairSession, setPairSession] = useState<{
    deviceCode: string;
    userCode: string;
    expiresAt: number;
    pollIntervalMs: number;
    status: "pending" | "denied" | "expired" | "consumed" | "approved";
    rateLimitWaitSec: number | null;
  } | null>(null);
  const [nowTick, setNowTick] = useState(Date.now());
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!allowDeviceCodeLogin && tab === "device_code") {
      setTab("oauth");
    }
  }, [allowDeviceCodeLogin, tab]);

  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  const handleKeySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorBanner(null);
    setSubmitting(true);
    try {
      await loginWithAccessKey(accessKey, deviceName);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "Access Key 登录失败");
    } finally {
      setSubmitting(false);
    }
  };

  const startDevicePairing = async () => {
    if (!allowDeviceCodeLogin) {
      setErrorBanner("Web 端不支持发起 6 位设备配对码，请使用 OAuth 或 Access Key 登录");
      return;
    }
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    setErrorBanner(null);
    setSubmitting(true);
    try {
      const started = await adapter.startDeviceCode({
        deviceName: deviceName.trim() || "OmniSpark Client",
        platform: capabilities.platform,
      });
      const nextState = {
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        expiresAt: started.expiresAt,
        pollIntervalMs: started.pollIntervalMs,
        status: "pending" as const,
        rateLimitWaitSec: null,
      };
      setPairSession(nextState);
      scheduleNextPoll(started.deviceCode, started.pollIntervalMs);
    } catch (err) {
      if (err instanceof OmniSparkHttpError && err.status === 429) {
        setErrorBanner(
          `请求过于频繁（429 限流），请等待 ${err.retryAfterSec ?? 30} 秒后再试`,
        );
      } else {
        setErrorBanner(err instanceof Error ? err.message : "无法发起设备配对码");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const scheduleNextPoll = (deviceCode: string, delayMs: number) => {
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = setTimeout(async () => {
      try {
        const res = await adapter.pollDeviceCode({ deviceCode });
        if (res.status === "pending") {
          setPairSession((prev) =>
            prev ? { ...prev, status: "pending", rateLimitWaitSec: null } : null,
          );
          scheduleNextPoll(deviceCode, res.retryAfterMs ?? delayMs);
          return;
        }
        if (res.status === "approved") {
          setPairSession((prev) => (prev ? { ...prev, status: "approved" } : null));
          await completeAuthenticatedSession(res.auth.user, res.auth.deviceId);
          return;
        }
        setPairSession((prev) => (prev ? { ...prev, status: res.status } : null));
      } catch (err) {
        if (err instanceof OmniSparkHttpError && err.status === 429) {
          const waitSec = err.retryAfterSec ?? 5;
          setPairSession((prev) =>
            prev ? { ...prev, rateLimitWaitSec: waitSec } : null,
          );
          scheduleNextPoll(deviceCode, waitSec * 1000);
          return;
        }
        setErrorBanner(err instanceof Error ? err.message : "配对轮询中断");
      }
    }, delayMs);
  };

  const remainingPairSec = pairSession
    ? Math.max(0, Math.floor((pairSession.expiresAt - nowTick) / 1000))
    : 0;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-line bg-canvas-surface p-7 shadow-soft">
        <header className="mb-6 text-center">
          <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-xl bg-accent text-white shadow-sm">
            <Sparkles className="h-5 w-5" />
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-ink">
            登录 OmniSpark
          </h1>
          <p className="mt-1.5 text-sm text-ink-secondary">
            邀请制私有工作台 · 跨端划词与富文本同步（不开放陌生人公开注册）
          </p>
        </header>

        {/* Segmented Auth Mode Tabs (6-digit device pairing start is native-only per API.md §4 & §8) */}
        <div
          role="tablist"
          aria-label="登录方式"
          className={`mb-5 grid ${allowDeviceCodeLogin ? "grid-cols-3" : "grid-cols-2"} gap-1 rounded-xl bg-canvas-subtle p-1 text-xs font-medium`}
        >
          <button
            id="auth-tab-oauth"
            type="button"
            role="tab"
            aria-selected={tab === "oauth"}
            onClick={() => {
              setTab("oauth");
              setErrorBanner(null);
            }}
            className={`rounded-lg py-2 transition-all ${
              tab === "oauth"
                ? "bg-canvas-surface text-ink shadow-sm"
                : "text-ink-secondary hover:text-ink"
            }`}
          >
            OAuth 授权
          </button>
          <button
            id="auth-tab-key"
            type="button"
            role="tab"
            aria-selected={tab === "access_key"}
            onClick={() => {
              setTab("access_key");
              setErrorBanner(null);
            }}
            className={`rounded-lg py-2 transition-all ${
              tab === "access_key"
                ? "bg-canvas-surface text-ink shadow-sm"
                : "text-ink-secondary hover:text-ink"
            }`}
          >
            Access Key
          </button>
          {allowDeviceCodeLogin ? (
            <button
              id="auth-tab-device"
              type="button"
              role="tab"
              aria-selected={tab === "device_code"}
              onClick={() => {
                setTab("device_code");
                setErrorBanner(null);
              }}
              className={`rounded-lg py-2 transition-all ${
                tab === "device_code"
                  ? "bg-canvas-surface text-ink shadow-sm"
                  : "text-ink-secondary hover:text-ink"
              }`}
            >
              6位配对码
            </button>
          ) : null}
        </div>

        {errorBanner ? (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-600 dark:text-red-400"
          >
            {errorBanner}
          </div>
        ) : null}

        {tab === "oauth" ? (
          <div className="space-y-3.5">
            <div>
              <label
                htmlFor="auth-invite-code-input"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                受邀注册码（已绑定账号留空；首次受邀绑定必填）
              </label>
              <input
                id="auth-invite-code-input"
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="例如：OMNI-FAMILY-2026"
                className="w-full rounded-xl border border-line bg-canvas px-3.5 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </div>

            <button
              id="btn-oauth-github"
              type="button"
              onClick={() => void startOAuthLogin("github", inviteCode)}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-canvas-elevated px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-canvas-subtle"
            >
              <span>使用 GitHub 账号继续</span>
            </button>

            <button
              id="btn-oauth-google"
              type="button"
              onClick={() => void startOAuthLogin("google", inviteCode)}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover"
            >
              <span>使用 Google 账号继续</span>
            </button>

            <p className="flex items-center justify-center gap-1.5 pt-1 text-[11px] text-ink-muted">
              <ShieldCheck className="h-3.5 w-3.5 text-accent" />
              <span>两段式 PKCE + 服务端固定回调保护，绝不下发上游原始密钥</span>
            </p>
          </div>
        ) : null}

        {tab === "access_key" ? (
          <form onSubmit={(e) => void handleKeySubmit(e)} className="space-y-3.5">
            <div>
              <label
                htmlFor="auth-access-key-input"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                高熵 Access Key（由管理员一次性签发）
              </label>
              <input
                id="auth-access-key-input"
                type="password"
                required
                minLength={24}
                value={accessKey}
                onChange={(e) => setAccessKey(e.target.value)}
                placeholder="omsk_live_..."
                className="w-full rounded-xl border border-line bg-canvas px-3.5 py-2 font-mono text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="auth-device-name-input"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                当前设备名称（便于在设备管理中识别）
              </label>
              <input
                id="auth-device-name-input"
                type="text"
                required
                maxLength={64}
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                className="w-full rounded-xl border border-line bg-canvas px-3.5 py-2 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </div>
            <button
              id="btn-access-key-submit"
              type="submit"
              disabled={submitting || accessKey.trim().length < 24}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <KeyRound className="h-4 w-4" />
              )}
              <span>验证密钥并登录</span>
            </button>
          </form>
        ) : null}

        {allowDeviceCodeLogin && tab === "device_code" ? (
          <div className="space-y-4">
            {!pairSession ? (
              <>
                <p className="text-xs leading-relaxed text-ink-secondary">
                  适用于 iOS SideStore / Android 手机快速免输密码登录：生成 6 位配对码后，在已登录电脑的「设置 → 配对新设备」核对设备信息并点击批准。
                </p>
                <div>
                  <label
                    htmlFor="pair-device-name-input"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    本机显示名称
                  </label>
                  <input
                    id="pair-device-name-input"
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    className="w-full rounded-xl border border-line bg-canvas px-3.5 py-2 text-sm text-ink focus:border-accent focus:outline-none"
                  />
                </div>
                <button
                  id="btn-start-device-code"
                  type="button"
                  disabled={submitting}
                  onClick={() => void startDevicePairing()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-50"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <QrCode className="h-4 w-4" />
                  )}
                  <span>获取 6 位设备配对码</span>
                </button>
              </>
            ) : (
              <div className="rounded-xl border border-line bg-canvas p-4 text-center">
                <div className="text-xs text-ink-secondary">请在已登录设备上输入以下 6 位短码</div>
                <div
                  data-testid="device-user-code"
                  className="my-3 font-mono text-3xl font-bold tracking-[0.28em] text-ink tabular-nums"
                >
                  {pairSession.userCode}
                </div>

                {pairSession.status === "pending" && remainingPairSec > 0 ? (
                  <div className="flex items-center justify-center gap-1.5 text-xs text-ink-secondary tabular-nums">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                    <span>
                      等待已登录端核对批准（剩余 {Math.floor(remainingPairSec / 60)}:
                      {String(remainingPairSec % 60).padStart(2, "0")}）
                    </span>
                  </div>
                ) : null}

                {pairSession.rateLimitWaitSec ? (
                  <div className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                    轮询触发 429 限流保护，将在 {pairSession.rateLimitWaitSec}s 后自动重试
                  </div>
                ) : null}

                {pairSession.status === "denied" ? (
                  <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-red-500">
                    <XCircle className="h-4 w-4" />
                    <span>配对请求已被已登录设备拒绝（denied）</span>
                  </div>
                ) : null}

                {pairSession.status === "expired" || remainingPairSec === 0 ? (
                  <div className="mt-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                    配对码已满 5 分钟到期失效（expired），请重新生成
                  </div>
                ) : null}

                {pairSession.status === "consumed" ? (
                  <div className="mt-2 text-xs font-medium text-amber-600">
                    该配对码已被单次消费（consumed），请重新发起
                  </div>
                ) : null}

                {pairSession.status === "approved" ? (
                  <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-500">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>已批准，正在进入工作台…</span>
                  </div>
                ) : null}

                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void startDevicePairing()}
                    className="inline-flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-secondary hover:bg-canvas-subtle"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>重新生成</span>
                  </button>
                  {adapter.isMock && pairSession.status === "pending" ? (
                    <button
                      id="btn-mock-approve-device-code"
                      type="button"
                      onClick={() =>
                        mockBackendInstance.approveDeviceCodeInDemo(
                          pairSession.userCode,
                          "admin",
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                      <span>[Mock 演示] 模拟信任端批准</span>
                    </button>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {adapter.isMock ? (
          <div className="mt-6 border-t border-line pt-4">
            <div className="mb-2 text-center text-[11px] font-medium uppercase tracking-wider text-ink-muted">
              M1 Mock 独立验收 · 一键体验不同权限视角
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                id="btn-mock-login-admin"
                type="button"
                onClick={() => void switchMockAccountRole("admin")}
                className="rounded-xl border border-line bg-canvas px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-accent hover:bg-accent-soft"
              >
                管理员（林深 Admin）
              </button>
              <button
                id="btn-mock-login-member"
                type="button"
                onClick={() => void switchMockAccountRole("member")}
                className="rounded-xl border border-line bg-canvas px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-accent hover:bg-accent-soft"
              >
                亲友子号（小满 Member）
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </main>
  );
};
