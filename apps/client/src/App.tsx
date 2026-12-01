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
      <div className="flex min-h-screen items-center justify-center bg-canvas text-ink-muted">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          <span>连接中…</span>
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
    <div className="app-viewport safe-area-insets flex w-full overflow-hidden bg-canvas text-ink">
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
          aria-label="对话列表"
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileDrawerOpen(false);
          }}
          className="safe-area-insets fixed inset-0 z-40 flex bg-black/35 backdrop-blur-[1px] lg:hidden"
        >
          <div className="relative flex h-full">
            <WorkspaceSidebar />
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              className="m-3 flex h-8 w-8 items-center justify-center rounded-full bg-canvas-surface text-ink-secondary shadow-md hover:text-ink"
              aria-label="收起侧栏"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      ) : null}

      {/* Center Main Workspace */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Top Frosted Workspace Bar */}
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-line/60 bg-canvas/85 px-4 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2">
            <button
              id="btn-mobile-drawer"
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              className="rounded-lg p-1.5 text-ink-secondary transition-colors hover:bg-canvas-subtle hover:text-ink lg:hidden"
              aria-label="打开对话列表"
            >
              <Menu className="h-4 w-4" />
            </button>
            <h1
              className={`truncate text-sm font-medium tracking-tight ${
                activeConv?.title ? "text-ink" : "text-ink-muted"
              }`}
            >
              {activeConv?.title ?? "新对话"}
            </h1>
          </div>

          <div className="flex items-center gap-1">
            {adapter.isMock && !nativeBridge.isNativeTauri() ? (
              <button
                id="btn-toggle-m1-demo-bar"
                type="button"
                onClick={() => setDemoBarOpen((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                  demoBarOpen
                    ? "bg-accent-soft text-accent"
                    : "text-ink-muted hover:bg-canvas-subtle hover:text-ink"
                }`}
              >
                <FlaskConical className="h-3.5 w-3.5" />
                <span>预览</span>
              </button>
            ) : null}

            <button
              id="btn-quick-theme-toggle"
              type="button"
              title="切换主题"
              onClick={() =>
                void updatePreferences({
                  theme: currentTheme === "dark" ? "light" : "dark",
                })
              }
              className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink"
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
          <div className="flex flex-wrap items-center gap-1.5 border-b border-line/70 bg-canvas-subtle/70 px-4 py-1.5 text-xs">
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("selection_panel", "macos")}
              className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              macOS 划词
            </button>
            <button
              type="button"
              onClick={() =>
                void setLaunchPreviewEnvironment("process_text_sheet", "android")
              }
              className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              Android 半屏卡
            </button>
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("main", "ios")}
              className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              iOS
            </button>
            <button
              type="button"
              onClick={() => void setLaunchPreviewEnvironment("main", "macos")}
              className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              macOS
            </button>
            <span className="mx-0.5 h-3.5 w-px bg-line" aria-hidden="true" />
            <button
              type="button"
              onClick={() =>
                void switchMockAccountRole(user.role === "admin" ? "member" : "admin")
              }
              className="rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 font-medium text-accent transition-colors hover:bg-accent-soft"
            >
              {user.role === "admin" ? "切至成员" : "切至管理员"}
            </button>
            <button
              type="button"
              onClick={() => {
                mockBackendInstance.simulateSnapshotEpochRollback();
                showToast("info", "已重置同步快照");
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-ink-secondary transition-colors hover:text-ink"
            >
              <RefreshCcw className="h-3 w-3" />
              <span>快照重置</span>
            </button>
          </div>
        ) : null}

        {/* Scrollable Conversation Stream */}
        <MessageList />

        {/* Bottom Rich Composer */}
        <div className="shrink-0 px-3 pt-1.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:px-6">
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
      className="fixed top-[calc(env(safe-area-inset-top,0px)+1rem)] right-[calc(env(safe-area-inset-right,0px)+1rem)] z-[60] flex max-w-sm items-center gap-2 rounded-xl border border-line/80 bg-canvas-elevated/95 px-3.5 py-2 text-xs font-medium text-ink shadow-floating backdrop-blur-md"
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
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
        className="ml-0.5 rounded p-0.5 text-ink-muted transition-colors hover:text-ink"
        aria-label="关闭通知"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
};
