import {
  DEFAULT_SELECTION_PRESETS,
  type MacSelectionToolbarEvent,
  type SelectionPreset,
} from "@omnispark/shared";
import {
  Check,
  Copy,
  Loader2,
  MessageSquareMore,
  Pin,
  Sparkles,
  X,
} from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { nativeBridge } from "../../services/index.js";
import { useAppStore } from "../../store/app-store.js";
import { selectionSessionErrorMessage } from "../../services/session-errors.js";
import { SafeMarkdown } from "../markdown/SafeMarkdown.js";

export const MacSelectionPanel: React.FC = () => {
  const preferences = useAppStore((s) => s.sync.preferences);
  const messagesByConversation = useAppStore((s) => s.sync.messagesByConversation);
  const streamingConversationId = useAppStore((s) => s.streamingConversationId);
  const runSelectionStream = useAppStore((s) => s.runSelectionStream);
  const refreshSelectionSession = useAppStore((s) => s.refreshSelectionSession);
  const stopActiveStream = useAppStore((s) => s.stopActiveStream);
  const promoteSelectionConversation = useAppStore(
    (s) => s.promoteSelectionConversation,
  );
  const setLaunchPreviewEnvironment = useAppStore(
    (s) => s.setLaunchPreviewEnvironment,
  );

  const [selectionEvent, setSelectionEvent] =
    useState<MacSelectionToolbarEvent | null>(null);
  const [expandedPreset, setExpandedPreset] = useState<SelectionPreset | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [pinned, setPinned] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sessionLoading, setSessionLoading] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastResizeTsRef = useRef<number>(0);
  const selectionVersion = useRef(0);
  const conversationOwner = useRef<string | null>(null);

  const presets = [...(preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS)].sort(
    (a, b) => a.order - b.order,
  );

  useEffect(() => {
    const unsubShow = nativeBridge.onMacSelectionToolbarShow((ev) => {
      const version = ++selectionVersion.current;
      stopActiveStream();
      setSelectionEvent(ev);
      setExpandedPreset(null);
      setConversationId(null);
      conversationOwner.current = null;
      const state = useAppStore.getState();
      setSessionLoading(!state.user || !state.providersReady);
      void refreshSelectionSession().catch(() => undefined).finally(() => {
        if (selectionVersion.current === version) setSessionLoading(false);
      });
    });

    const unsubHidden = nativeBridge.onSelectionWindowHidden(() => {
      selectionVersion.current += 1;
      // Handoff §4.3: Immediately abort active stream and clean up when hidden!
      stopActiveStream();
      setExpandedPreset(null);
      setConversationId(null);
      setSelectionEvent(null);
      setSessionLoading(false);
    });

    // Seed an initial event if opened directly via ?view=selection_panel in browser preview
    if (!nativeBridge.isNativeTauri()) {
      const seeded = nativeBridge.triggerSimulatedMacSelection();
      setSelectionEvent(seeded);
    }

    return () => {
      selectionVersion.current += 1;
      unsubShow();
      unsubHidden();
    };
  }, [stopActiveStream, refreshSelectionSession]);

  const throttledResize = () => {
    if (!selectionEvent || !cardRef.current) return;
    const now = Date.now();
    if (now - lastResizeTsRef.current < 120) return;
    lastResizeTsRef.current = now;
    const measuredHeight = Math.min(
      640,
      Math.max(220, Math.ceil(cardRef.current.getBoundingClientRect().height + 16)),
    );
    void nativeBridge.resizeSelectionWindow({
      selectionId: selectionEvent.selectionId,
      height: measuredHeight,
    });
  };

  const handleSelectPreset = async (preset: SelectionPreset) => {
    if (!selectionEvent) return;
    const version = selectionVersion.current;
    try {
      await refreshSelectionSession();
    } catch (error) {
      useAppStore.getState().showToast("error", selectionSessionErrorMessage(error));
      return;
    }
    if (selectionVersion.current !== version) return;
    const state = useAppStore.getState();
    const freshPreset = (state.sync.preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS)
      .find((item) => item.id === preset.id);
    if (!freshPreset) {
      state.showToast("info", "划词预设已变更，请重新选择");
      return;
    }
    setExpandedPreset(freshPreset);

    await nativeBridge.expandSelectionWindow({
      selectionId: selectionEvent.selectionId,
      presetId: freshPreset.id,
      width: 440,
      height: 290,
    });
    if (selectionVersion.current !== version) return;

    const owner = `${state.user?.id}:${state.deviceId}`;
    const nextConvId = conversationOwner.current === owner && conversationId
      ? conversationId : `sel-${crypto.randomUUID()}`;
    conversationOwner.current = owner;
    setConversationId(nextConvId);

    const result = await runSelectionStream({
      text: selectionEvent.text,
      preset: freshPreset,
      sourcePlatform: "macos",
      sourceApp: selectionEvent.sourceAppName ?? selectionEvent.sourceApp,
      existingConversationId: nextConvId,
      onChunk: throttledResize,
      isCurrent: () => selectionVersion.current === version,
      ...(state.user && state.deviceId ? { preparedSession: { userId: state.user.id, deviceId: state.deviceId } } : {}),
    });
    if (selectionVersion.current !== version) return;
    if (result) setConversationId(result.conversationId);
    throttledResize();
  };

  const togglePin = async () => {
    const next = !pinned;
    setPinned(next);
    await nativeBridge.setSelectionWindowPinned({ pinned: next });
  };

  const handleClose = async () => {
    stopActiveStream();
    await nativeBridge.hideSelectionWindow({
      selectionId: selectionEvent?.selectionId ?? null,
    });
    if (!nativeBridge.isNativeTauri()) {
      await setLaunchPreviewEnvironment("main", "web");
    }
  };

  const latestReply =
    conversationId
      ? [...(messagesByConversation[conversationId] ?? [])]
          .reverse()
          .find((m) => m.role === "assistant")?.contentMarkdown ?? ""
      : "";

  const isStreaming =
    Boolean(conversationId) && streamingConversationId === conversationId;

  const handleCopy = async () => {
    if (!latestReply) return;
    try {
      await navigator.clipboard.writeText(latestReply);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore
    }
  };

  return (
    <div
      data-testid="mac-selection-panel-root"
      className="flex min-h-screen flex-col items-center justify-center p-4"
    >
      {!selectionEvent ? (
        <div className="rounded-2xl border border-line/80 bg-canvas-elevated/95 px-4 py-2.5 text-xs text-ink-muted shadow-floating backdrop-blur-xl">
          等待划词…
          {!nativeBridge.isNativeTauri() ? (
            <button
              type="button"
              onClick={() => nativeBridge.triggerSimulatedMacSelection()}
              className="ml-2 font-medium text-accent hover:underline"
            >
              模拟划词
            </button>
          ) : null}
        </div>
      ) : !expandedPreset ? (
        /* Stage 1: Compact Non-Activating NSPanel Capsule Toolbar */
        <div
          data-testid="mac-selection-capsule"
          role="toolbar"
          aria-label="划词工具条"
          className="inline-flex items-center gap-0.5 rounded-full border border-line-strong/80 bg-canvas-elevated/95 px-1.5 py-1 shadow-floating backdrop-blur-xl"
        >
          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-white">
            <Sparkles className="h-3 w-3" />
          </span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              data-testid={`mac-preset-${preset.id}`}
              disabled={sessionLoading}
              onClick={() => void handleSelectPreset(preset)}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-ink transition-colors hover:bg-canvas-subtle disabled:opacity-45"
            >
              <span>{preset.icon}</span>
              <span>{preset.label}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => void handleClose()}
            className="ml-0.5 rounded-full p-1 text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink"
            aria-label="关闭划词条"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        /* Stage 2: Expanded Streaming Result Card */
        <div
          ref={cardRef}
          data-testid="mac-selection-expanded-card"
          className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-line-strong/80 bg-canvas-elevated/95 shadow-floating backdrop-blur-xl"
        >
          {/* Header with Preset Switcher + Pin + Close */}
          <div className="flex items-center justify-between border-b border-line/70 px-3 py-2">
            <div className="flex items-center gap-1 overflow-x-auto">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => void handleSelectPreset(p)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors ${
                    expandedPreset.id === p.id
                      ? "bg-accent-soft text-accent"
                      : "text-ink-secondary hover:bg-canvas-subtle hover:text-ink"
                  }`}
                >
                  <span>{p.icon}</span>
                  <span>{p.label}</span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-0.5 pl-2">
              <button
                id="btn-mac-selection-pin"
                type="button"
                aria-pressed={pinned}
                aria-label={pinned ? "取消固定" : "固定窗口"}
                title={pinned ? "取消固定" : "固定窗口"}
                onClick={() => void togglePin()}
                className={`rounded-lg p-1.5 transition-colors ${
                  pinned
                    ? "bg-accent-soft text-accent"
                    : "text-ink-muted hover:bg-canvas-subtle hover:text-ink"
                }`}
              >
                <Pin className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleClose()}
                className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink"
                aria-label="关闭浮窗"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Selected Source Snippet */}
          <div className="border-b border-line/60 bg-canvas-subtle/45 px-3.5 py-2 text-xs text-ink-secondary">
            <div className="line-clamp-2">{selectionEvent.text}</div>
            {selectionEvent.truncated ? (
              <span className="mt-1 inline-block text-[11px] text-amber-600 dark:text-amber-400">
                内容过长，已截取前 20,000 字
              </span>
            ) : null}
          </div>

          {/* Streaming Markdown Result */}
          <div className="max-h-72 overflow-y-auto px-4 py-3">
            {latestReply ? (
              <SafeMarkdown markdown={latestReply} />
            ) : (
              <div className="flex items-center gap-2 py-3 text-xs text-ink-muted">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
                <span>生成中…</span>
              </div>
            )}
          </div>

          {/* Footer: Copy + Promote to Permanent Main Window Chat */}
          <div className="flex items-center justify-between border-t border-line/70 bg-canvas-subtle/30 px-3.5 py-2">
            <button
              type="button"
              disabled={!latestReply}
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-ink-secondary transition-colors hover:bg-canvas-subtle hover:text-ink disabled:opacity-40"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                  <span className="text-emerald-600 dark:text-emerald-400">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制</span>
                </>
              )}
            </button>

            <button
              id="btn-mac-promote-selection"
              type="button"
              disabled={!conversationId || isStreaming}
              onClick={() => {
                if (conversationId) {
                  void promoteSelectionConversation(conversationId, {
                    fromFloatingSelectionWindow: true,
                  });
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
            >
              <MessageSquareMore className="h-3.5 w-3.5" />
              <span>续聊</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
