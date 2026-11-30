import { DEFAULT_SELECTION_PRESETS, type SelectionPreset } from "@omnispark/shared";
import {
  Check,
  Copy,
  Loader2,
  MessageSquareMore,
  Replace,
  X,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import { nativeBridge } from "../../services/index.js";
import { useAppStore } from "../../store/app-store.js";
import { SafeMarkdown } from "../markdown/SafeMarkdown.js";

export const AndroidProcessTextSheet: React.FC = () => {
  const activeAndroidProcessText = useAppStore((s) => s.activeAndroidProcessText);
  const activeAndroidProcessTextId = useAppStore((s) => s.activeAndroidProcessTextId);
  const providersReady = useAppStore((s) => s.providersReady);
  const claimAutoRun = useAppStore((s) => s.claimAndroidProcessTextAutoRun);
  const preferences = useAppStore((s) => s.sync.preferences);
  const messagesByConversation = useAppStore((s) => s.sync.messagesByConversation);
  const streamingConversationId = useAppStore((s) => s.streamingConversationId);
  const runSelectionStream = useAppStore((s) => s.runSelectionStream);
  const stopActiveStream = useAppStore((s) => s.stopActiveStream);
  const promoteSelectionConversation = useAppStore(
    (s) => s.promoteSelectionConversation,
  );
  const setLaunchPreviewEnvironment = useAppStore(
    (s) => s.setLaunchPreviewEnvironment,
  );

  const presets = [...(preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS)].sort(
    (a, b) => a.order - b.order,
  );

  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    activeAndroidProcessText?.presetId ?? "translate",
  );
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!activeAndroidProcessText || !activeAndroidProcessTextId || !providersReady) return;
    const initialPreset =
      presets.find((p) => p.id === activeAndroidProcessText.presetId) ??
      presets[0];
    if (initialPreset && claimAutoRun(activeAndroidProcessTextId)) {
      setSelectedPresetId(initialPreset.id);
      void triggerPresetRun(initialPreset, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAndroidProcessText, activeAndroidProcessTextId, providersReady, claimAutoRun]);

  const triggerPresetRun = async (preset: SelectionPreset, newIntent = false) => {
    if (!activeAndroidProcessText) return;
    setSelectedPresetId(preset.id);
    const nextConvId = (!newIntent && conversationId) || `sel-pt-${crypto.randomUUID().slice(0, 10)}`;
    setConversationId(nextConvId);

    await runSelectionStream({
      text: activeAndroidProcessText.text,
      preset,
      sourcePlatform: "android",
      sourceApp: activeAndroidProcessText.sourcePackage,
      existingConversationId: nextConvId,
    });
  };

  const latestReply =
    conversationId
      ? [...(messagesByConversation[conversationId] ?? [])]
          .reverse()
          .find((m) => m.role === "assistant")?.contentMarkdown ?? ""
      : "";

  const isStreaming =
    Boolean(conversationId) && streamingConversationId === conversationId;

  const handleDismiss = async (replacementText?: string) => {
    stopActiveStream();
    await nativeBridge.dismissAndroidSheet(
      replacementText !== undefined ? { replacementText } : {},
    );
    if (!nativeBridge.isNativeTauri()) {
      await setLaunchPreviewEnvironment("main", "web");
    }
  };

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
      data-testid="android-process-text-root"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          void handleDismiss();
        }
      }}
      className="fixed inset-0 flex flex-col justify-end bg-black/35 backdrop-blur-[2px]"
    >
      <section
        aria-label="划词半屏卡片"
        className="mx-auto w-full max-w-lg rounded-t-3xl border-t border-line/80 bg-canvas-surface shadow-floating"
      >
        {/* Drag Handle + Header */}
        <div className="flex flex-col items-center pt-2.5 pb-1">
          <div className="h-1 w-9 rounded-full bg-line-strong/80" />
        </div>

        <div className="flex items-center justify-between border-b border-line/70 px-4 py-2.5">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={!providersReady}
                onClick={() => void triggerPresetRun(preset)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-45 ${
                  selectedPresetId === preset.id
                    ? "bg-accent-soft text-accent ring-1 ring-inset ring-accent/25"
                    : "bg-canvas-subtle text-ink-secondary hover:text-ink"
                }`}
              >
                <span>{preset.icon}</span>
                <span>{preset.label}</span>
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void handleDismiss()}
            className="ml-2 rounded-full p-1.5 text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink"
            aria-label="关闭半屏卡"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Source Text Excerpt */}
        <div className="border-b border-line/60 bg-canvas-subtle/45 px-4 py-2 text-xs text-ink-secondary">
          <div className="line-clamp-2">
            {activeAndroidProcessText?.text ?? "等待文本…"}
          </div>
          {activeAndroidProcessText?.truncated ? (
            <span className="mt-1 inline-block text-[11px] text-amber-600 dark:text-amber-400">
              内容过长，已截取前 20,000 字
            </span>
          ) : null}
        </div>

        {/* Result Body */}
        <div className="max-h-[46vh] min-h-[140px] overflow-y-auto px-4 py-3.5">
          {latestReply ? (
            <SafeMarkdown markdown={latestReply} />
          ) : (
            <div className="flex items-center gap-2 py-6 text-xs text-ink-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>生成中…</span>
            </div>
          )}
        </div>

        {/* Bottom Actions: Copy + Write-Back (if readOnly === false) + Promote */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 px-4 pt-3 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!latestReply}
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1 rounded-xl border border-line/80 px-3 py-1.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-canvas-subtle hover:text-ink disabled:opacity-40"
            >
              {copied ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  <span>复制</span>
                </>
              )}
            </button>

            {activeAndroidProcessText && !activeAndroidProcessText.readOnly ? (
              <button
                id="btn-android-replace-text"
                type="button"
                disabled={!latestReply || isStreaming}
                onClick={() => void handleDismiss(latestReply)}
                className="inline-flex items-center gap-1 rounded-xl border border-accent/35 bg-accent-soft px-3 py-1.5 text-xs font-medium text-accent transition-colors hover:bg-accent hover:text-white disabled:opacity-40"
              >
                <Replace className="h-3.5 w-3.5" />
                <span>替换原文</span>
              </button>
            ) : null}
          </div>

          <button
            id="btn-android-promote-selection"
            type="button"
            disabled={!conversationId || isStreaming}
            onClick={() => {
              if (conversationId) {
                void promoteSelectionConversation(conversationId, {
                  fromFloatingSelectionWindow: true,
                });
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-accent px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-45"
          >
            <MessageSquareMore className="h-3.5 w-3.5" />
            <span>续聊</span>
          </button>
        </div>
      </section>
    </div>
  );
};
