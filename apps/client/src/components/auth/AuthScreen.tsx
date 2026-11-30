import {
  CheckCircle2,
  KeyRound,
  Loader2,
  QrCode,
  RefreshCw,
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
      setErrorBanner(err instanceof Error ? err.message : "登录失败");
    } finally {
      setSubmitting(false);
    }
  };

  const startDevicePairing = async () => {
    if (!allowDeviceCodeLogin) {
      setErrorBanner("当前平台不支持配对码登录");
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
        setErrorBanner(`操作过于频繁，请 ${err.retryAfterSec ?? 30} 秒后再试`);
      } else {
        setErrorBanner(err instanceof Error ? err.message : "无法获取配对码");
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
        setErrorBanner(err instanceof Error ? err.message : "配对中断");
      }
    }, delayMs);
  };

  const remainingPairSec = pairSession
    ? Math.max(0, Math.floor((pairSession.expiresAt - nowTick) / 1000))
    : 0;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-canvas px-4 py-12">
      <div className="w-full max-w-[380px] rounded-2xl border border-line/80 bg-canvas-surface p-7 shadow-soft">
        <header className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-white shadow-sm">
            <Sparkles className="h-5 w-5" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-ink">
            OmniSpark
          </h1>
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
            className={`rounded-lg py-1.5 transition-all ${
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
            className={`rounded-lg py-1.5 transition-all ${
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
              className={`rounded-lg py-1.5 transition-all ${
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
            className="mb-4 rounded-xl border border-red-500/25 bg-red-500/[0.07] px-3 py-2 text-xs text-red-600 dark:text-red-400"
          >
            {errorBanner}
          </div>
        ) : null}

        {tab === "oauth" ? (
          <div className="space-y-3">
            <button
              id="btn-oauth-google"
              type="button"
              onClick={() => void startOAuthLogin("google", inviteCode)}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover"
            >
              <GoogleGlyph />
              <span>使用 Google 登录</span>
            </button>

            <button
              id="btn-oauth-github"
              type="button"
              onClick={() => void startOAuthLogin("github", inviteCode)}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-canvas px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:bg-canvas-subtle"
            >
              <GitHubGlyph />
              <span>使用 GitHub 登录</span>
            </button>

            <div className="pt-2">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <label
                  htmlFor="auth-invite-code-input"
                  className="font-medium text-ink-secondary"
                >
                  邀请码
                </label>
                <span className="text-[11px] text-ink-muted">首次选填</span>
              </div>
              <input
                id="auth-invite-code-input"
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="OMNI-XXXX"
                className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
              />
            </div>
          </div>
        ) : null}

        {tab === "access_key" ? (
          <form onSubmit={(e) => void handleKeySubmit(e)} className="space-y-3.5">
            <div>
              <label
                htmlFor="auth-access-key-input"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                Access Key
              </label>
              <input
                id="auth-access-key-input"
                type="password"
                required
                minLength={24}
                value={accessKey}
                onChange={(e) => setAccessKey(e.target.value)}
                placeholder="omsk_live_..."
                className="w-full rounded-xl border border-line bg-canvas px-3 py-2 font-mono text-sm text-ink placeholder:text-ink-muted/70 focus:border-accent focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="auth-device-name-input"
                className="mb-1.5 block text-xs font-medium text-ink-secondary"
              >
                设备名称
              </label>
              <input
                id="auth-device-name-input"
                type="text"
                required
                maxLength={64}
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </div>
            <button
              id="btn-access-key-submit"
              type="submit"
              disabled={submitting || accessKey.trim().length < 24}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <KeyRound className="h-4 w-4" />
              )}
              <span>登录</span>
            </button>
          </form>
        ) : null}

        {allowDeviceCodeLogin && tab === "device_code" ? (
          <div className="space-y-3.5">
            {!pairSession ? (
              <>
                <div>
                  <label
                    htmlFor="pair-device-name-input"
                    className="mb-1.5 block text-xs font-medium text-ink-secondary"
                  >
                    设备名称
                  </label>
                  <input
                    id="pair-device-name-input"
                    type="text"
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm text-ink focus:border-accent focus:outline-none"
                  />
                </div>
                <button
                  id="btn-start-device-code"
                  type="button"
                  disabled={submitting}
                  onClick={() => void startDevicePairing()}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <QrCode className="h-4 w-4" />
                  )}
                  <span>获取配对码</span>
                </button>
              </>
            ) : (
              <div className="rounded-xl border border-line/80 bg-canvas p-5 text-center">
                <div className="text-xs text-ink-muted">在已登录设备输入</div>
                <div
                  data-testid="device-user-code"
                  className="my-3 font-mono text-3xl font-semibold tracking-[0.26em] text-ink tabular-nums"
                >
                  {pairSession.userCode}
                </div>

                {pairSession.status === "pending" && remainingPairSec > 0 ? (
                  <div className="flex items-center justify-center gap-1.5 text-xs text-ink-secondary tabular-nums">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                    <span>
                      等待批准 · {Math.floor(remainingPairSec / 60)}:
                      {String(remainingPairSec % 60).padStart(2, "0")}
                    </span>
                  </div>
                ) : null}

                {pairSession.rateLimitWaitSec ? (
                  <div className="mt-2 text-xs text-amber-600 dark:text-amber-400">
                    将在 {pairSession.rateLimitWaitSec}s 后重试
                  </div>
                ) : null}

                {pairSession.status === "denied" ? (
                  <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-red-500">
                    <XCircle className="h-3.5 w-3.5" />
                    <span>已拒绝</span>
                  </div>
                ) : null}

                {pairSession.status === "expired" || remainingPairSec === 0 ? (
                  <div className="mt-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                    已过期，请重新生成
                  </div>
                ) : null}

                {pairSession.status === "consumed" ? (
                  <div className="mt-2 text-xs font-medium text-amber-600">
                    已失效，请重新生成
                  </div>
                ) : null}

                {pairSession.status === "approved" ? (
                  <div className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-500">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>已批准</span>
                  </div>
                ) : null}

                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void startDevicePairing()}
                    className="inline-flex items-center gap-1 rounded-lg border border-line px-3 py-1.5 text-xs text-ink-secondary transition-colors hover:bg-canvas-subtle hover:text-ink"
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
                      <span>模拟批准</span>
                    </button>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        ) : null}

        {adapter.isMock ? (
          <div className="mt-6 border-t border-line/70 pt-4">
            <div className="mb-2 text-center text-[11px] text-ink-muted">
              演示账号
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                id="btn-mock-login-admin"
                type="button"
                onClick={() => void switchMockAccountRole("admin")}
                className="rounded-xl border border-line bg-canvas px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-canvas-subtle"
              >
                管理员
              </button>
              <button
                id="btn-mock-login-member"
                type="button"
                onClick={() => void switchMockAccountRole("member")}
                className="rounded-xl border border-line bg-canvas px-3 py-2 text-xs font-medium text-ink transition-colors hover:border-line-strong hover:bg-canvas-subtle"
              >
                成员
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </main>
  );
};

const GitHubGlyph: React.FC = () => (
  <svg
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
    className="h-4 w-4 shrink-0"
  >
    <path d="M8 0C3.58 0 0 3.58 0 8a8 8 0 0 0 5.47 7.59c.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

const GoogleGlyph: React.FC = () => (
  <svg
    viewBox="0 0 18 18"
    fill="currentColor"
    aria-hidden="true"
    className="h-3.5 w-3.5 shrink-0"
  >
    <path d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
    <path d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.33-1.58-5.04-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
    <path d="M3.96 10.72a5.41 5.41 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3-2.33Z" />
    <path d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3 2.33C4.67 5.16 6.66 3.58 9 3.58Z" />
  </svg>
);
