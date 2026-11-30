import {
  FlaskConical,
  Loader2,
  Menu,
  Moon,
  RefreshCcw,
  Sun,
  X,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import { AuthScreen } from "./components/auth/AuthScreen.js";
import { MessageList } from "./components/chat/MessageList.js";
import { RichComposer } from "./components/editor/RichComposer.js";
import { AndroidProcessTextSheet } from "./components/selection/AndroidProcessTextSheet.js";
import { MacSelectionPanel } from "./components/selection/MacSelectionPanel.js";
import { SettingsModal } from "./components/settings/SettingsModal.js";
import { WorkspaceSidebar } from "./components/sidebar/WorkspaceSidebar.js";
import {
  mockBackendInstance,
  nativeBridge,
} from "./services/index.js";
import { getActiveBackendAdapter, useAppStore } from "./store/app-store.js";

export const App: React.FC = () => {
  const booted = useAppStore((s) => s.booted);
  const authLoading = useAppStore((s) => s.authLoading);
  const user = useAppStore((s) => s.user);
  const launchMode = useAppStore((s) => s.launchMode);
  const capabilities = useAppStore((s) => s.capabilities);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.sync.conversations);
  const preferences = useAppStore((s) => s.sync.preferences);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const toastMessage = useAppStore((s) => s.toastMessage);

  const boot = useAppStore((s) => s.boot);
  const clearToast = useAppStore((s) => s.clearToast);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const updatePreferences = useAppStore((s) => s.updatePreferences);
  const setLaunchPreviewEnvironment = useAppStore(
    (s) => s.setLaunchPreviewEnvironment,
  );
  const switchMockAccountRole = useAppStore((s) => s.switchMockAccountRole);
  const showToast = useAppStore((s) => s.showToast);

  const [demoBarOpen, setDemoBarOpen] = useState(false);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    if (!toastMessage) return;
    const t = setTimeout(() => clearToast(), 3600);
    return () => clearTimeout(t);
  }, [toastMessage, clearToast]);

  const adapter = getActiveBackendAdapter();

  if (!booted || authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas text-ink-secondary">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>正在连接 OmniSpark 同步工作台…</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <ToastOverlay />
        <AuthScreen />
      </>
    );
  }

  if (launchMode === "selection_panel") {
    return (
      <>
        <ToastOverlay />
        <MacSelectionPanel />
      </>
    );
  }

  if (launchMode === "process_text_sheet") {
    return (
      <>
        <ToastOverlay />
        <AndroidProcessTextSheet />
      </>
    );
  }

  const activeConv = activeConversationId
    ? conversations[activeConversationId]
    : null;
  const currentTheme = preferences?.theme ?? "system";

  return (
    <div className="flex h-screen w-full overflow-hidden bg-canvas text-ink">
      <ToastOverlay />
      <SettingsModal />

      {/* Desktop Persistent Sidebar */}
      <div className="hidden lg:flex">
        <WorkspaceSidebar />
      </div>

      {/* Mobile Slide-Over Drawer (iOS SideStore / Android Single-Handed Friendly) */}
      {mobileDrawerOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="移动端对话抽屉"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileDrawerOpen(false);
          }}
          className="fixed inset-0 z-40 flex bg-black/40 backdrop-blur-[1px] lg:hidden"
        >
          <div className="relative flex h-full">
            <WorkspaceSidebar />
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              className="m-3 h-8 w-8 rounded-full bg-canvas-surface p-1.5 text-ink shadow-md"
              aria-label="收起侧栏"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Center Main Workspace */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Top Frosted Workspace Bar */}
        <header className="flex h-13 shrink-0 items-center justify-between border-b border-line bg-canvas-surface/80 px-4 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              id="btn-mobile-drawer"
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-canvas-subtle lg:hidden"
              aria-label="打开对话列表"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1 className="truncate text-sm font-semibold tracking-tight text-ink">
              {activeConv?.title ?? "新对话 · OmniSpark"}
            </h1>
            {capabilities.platform === "ios" ? (
              <span className="hidden rounded-full bg-canvas-subtle px-2 py-0.5 text-[10px] font-medium text-ink-muted sm:inline-block">
                iOS SideStore 单 ID
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5">
            {adapter.isMock && !nativeBridge.isNativeTauri() ? (
              <button
                id="btn-toggle-m1-demo-bar"
                type="button"
                onClick={() => setDemoBarOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:border-accent hover:text-accent"
              >
                <FlaskConical className="h-3 w-3" />
                <span>多端/权限预览</span>
              </button>
            ) : null}

            <button
              id="btn-quick-theme-toggle"
              type="button"
              title="切换亮暗主题"
              onClick={() =>
                void updatePreferences({
                  theme: currentTheme === "dark" ? "light" : "dark",
                })
              }
              className="rounded-lg p-1.5 text-ink-secondary hover:bg-canvas-subtle hover:text-ink"
              aria-label="切换亮暗主题"
            >
              {currentTheme === "dark" ? (
                <Sun className="h-4 w-4" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </button>
          </div>
        </header>

        {/* Optional M1 Browser Simulator Bar for Reviewing All Views & Sync Reset */}
        {demoBarOpen && adapter.isMock && !nativeBridge.isNativeTauri() ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-canvas-subtle/80 px-4 py-2 text-xs">
            <span className="font-semibold text-ink">M1 交互验收快速切换：</span>
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("selection_panel", "macos")}
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 hover:border-accent hover:text-accent"
            >
              预览 macOS 划词胶囊条
            </button>
            <button
              type="button"
              onClick={() =>
                void setLaunchPreviewEnvironment("process_text_sheet", "android")
              }
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 hover:border-accent hover:text-accent"
            >
              预览 Android 半屏划词卡
            </button>
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("main", "ios")}
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 hover:border-accent hover:text-accent"
            >
              切为 iOS SideStore 能力集
            </button>
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("main", "macos")}
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 hover:border-accent hover:text-accent"
            >
              切为 macOS 桌面能力集
            </button>
            <span className="h-3.5 w-px bg-line" />
            <button
              type="button"
              onClick={() =>
                void switchMockAccountRole(user.role === "admin" ? "member" : "admin")
              }
              className="rounded-lg border border-line bg-canvas-surface px-2.5 py-1 font-medium text-accent"
            >
              切换账号 ({user.role === "admin" ? "当前 Admin → 切 Member" : "当前 Member → 切 Admin"})
            </button>
            <button
              type="button"
              onClick={() => {
                const nextEpoch = mockBackendInstance.simulateSnapshotEpochRollback();
                showToast(
                  "info",
                  `已模拟 R2 快照回滚，世代轮换为 ${nextEpoch}，已自动触发 mode=full 重置同步`,
                );
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-canvas-surface px-2.5 py-1 text-ink-secondary hover:text-ink"
            >
              <RefreshCcw className="h-3 w-3" />
              <span>模拟快照世代重置</span>
            </button>
          </div>
        ) : null}

        {/* Scrollable Conversation Stream */}
        <MessageList />

        {/* Bottom Rich Composer */}
        <div className="shrink-0 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
          <RichComposer />
        </div>
      </main>
    </div>
  );
};

const ToastOverlay: React.FC = () => {
  const toastMessage = useAppStore((s) => s.toastMessage);
  const clearToast = useAppStore((s) => s.clearToast);
  if (!toastMessage) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed top-4 right-4 z-[60] flex max-w-sm items-center gap-2.5 rounded-xl border border-line bg-canvas-elevated px-4 py-2.5 text-xs font-medium text-ink shadow-floating"
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${
          toastMessage.kind === "error"
            ? "bg-red-500"
            : toastMessage.kind === "success"
              ? "bg-emerald-500"
              : "bg-accent"
        }`}
      />
      <span>{toastMessage.text}</span>
      <button
        type="button"
        onClick={clearToast}
        className="ml-1 text-ink-muted hover:text-ink"
        aria-label="关闭通知"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};
