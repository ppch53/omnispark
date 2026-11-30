import {
  SafeHttpUrlSchema,
  type Attachment,
  type Message,
} from "@omnispark/shared";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Globe,
  Image as ImageIcon,
  Languages,
  Lightbulb,
  Loader2,
  MessageSquareQuote,
  Quote,
  Sparkles,
} from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { plainTextToRichDoc } from "../../lib/rich-text.js";
import { getActiveBackendAdapter, useAppStore } from "../../store/app-store.js";
import { SafeMarkdown } from "../markdown/SafeMarkdown.js";

export const MessageList: React.FC = () => {
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.sync.conversations);
  const messagesByConversation = useAppStore((s) => s.sync.messagesByConversation);
  const streamingConversationId = useAppStore((s) => s.streamingConversationId);
  const setComposerQuote = useAppStore((s) => s.setComposerQuote);
  const sendRichMessage = useAppStore((s) => s.sendRichMessage);
  const promoteSelectionConversation = useAppStore(
    (s) => s.promoteSelectionConversation,
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [floatingQuoteBar, setFloatingQuoteBar] = useState<{
    messageId: string;
    snippet: string;
    top: number;
    left: number;
  } | null>(null);

  const activeConv = activeConversationId
    ? conversations[activeConversationId] ?? null
    : null;
  const messages = activeConversationId
    ? messagesByConversation[activeConversationId] ?? []
    : [];

  useEffect(() => {
    const el = containerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, activeConversationId]);

  useEffect(() => {
    const clearOnMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-reply-selection-bar]")) return;
      setFloatingQuoteBar(null);
    };
    document.addEventListener("mousedown", clearOnMouseDown);
    return () => document.removeEventListener("mousedown", clearOnMouseDown);
  }, []);

  const handleAssistantMouseUp = (messageId: string, bubbleEl: HTMLElement) => {
    const sel = window.getSelection();
    const raw = sel?.toString().trim() ?? "";
    if (!sel || !raw || raw.length < 2 || sel.rangeCount === 0) {
      return;
    }
    const range = sel.getRangeAt(0);
    if (!bubbleEl.contains(range.commonAncestorContainer)) {
      return;
    }
    const rect = range.getBoundingClientRect();
    const containerRect = containerRef.current?.getBoundingClientRect();
    if (!containerRect) return;

    const top = Math.max(
      12,
      rect.top - containerRect.top + (containerRef.current?.scrollTop ?? 0) - 42,
    );
    const left = Math.max(
      16,
      Math.min(
        containerRect.width - 240,
        rect.left - containerRect.left + rect.width / 2 - 110,
      ),
    );

    setFloatingQuoteBar({
      messageId,
      snippet: raw.slice(0, 2000),
      top,
      left,
    });
  };

  const triggerQuickFollowUp = async (mode: "translate" | "explain") => {
    if (!floatingQuoteBar) return;
    const { messageId, snippet } = floatingQuoteBar;
    setFloatingQuoteBar(null);
    window.getSelection()?.removeAllRanges();

    const prompt =
      mode === "translate"
        ? "请精准翻译上述引用片段（中文译英文，非中文译简体中文），并简述关键术语。"
        : "请用通俗易懂的简体中文深入浅出地解释上述引用片段。";

    await sendRichMessage({
      richDoc: plainTextToRichDoc(prompt),
      overrideQuote: { sourceMessageId: messageId, snippet },
    });
  };

  if (!activeConversationId || messages.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 text-center select-none">
        <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl border border-line/80 bg-canvas-surface text-accent shadow-soft">
          <Sparkles className="h-4 w-4" />
        </div>
        <span className="text-sm font-medium tracking-tight text-ink-muted">
          OmniSpark
        </span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="relative flex-1 overflow-y-auto px-4 py-6 sm:px-6"
    >
      {/* Quiet banner for unpromoted temporary selection conversation */}
      {activeConv?.type === "selection" ? (
        <div className="mx-auto mb-5 flex max-w-3xl items-center justify-between gap-3 rounded-xl border border-line/80 bg-canvas-subtle/70 px-3.5 py-2 text-xs">
          <div className="flex items-center gap-2 text-ink-secondary">
            <Clock className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
            <span>临时划词记录</span>
          </div>
          <button
            type="button"
            onClick={() => void promoteSelectionConversation(activeConv.id)}
            className="rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-accent-hover"
          >
            转为正式对话
          </button>
        </div>
      ) : null}

      {/* Floating In-Reply Selection Action Pill */}
      {floatingQuoteBar ? (
        <div
          data-reply-selection-bar="true"
          data-testid="in-reply-selection-bar"
          style={{ top: floatingQuoteBar.top, left: floatingQuoteBar.left }}
          className="absolute z-30 inline-flex items-center gap-0.5 rounded-full border border-line-strong/80 bg-canvas-elevated/95 px-1.5 py-1 text-xs font-medium text-ink shadow-floating backdrop-blur-md"
        >
          <button
            type="button"
            onClick={() => {
              setComposerQuote({
                sourceMessageId: floatingQuoteBar.messageId,
                snippet: floatingQuoteBar.snippet,
              });
              setFloatingQuoteBar(null);
              window.getSelection()?.removeAllRanges();
            }}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors hover:bg-accent-soft hover:text-accent"
          >
            <MessageSquareQuote className="h-3.5 w-3.5" />
            <span>引用追问</span>
          </button>
          <span className="h-3.5 w-px bg-line" aria-hidden="true" />
          <button
            type="button"
            onClick={() => void triggerQuickFollowUp("translate")}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors hover:bg-accent-soft hover:text-accent"
          >
            <Languages className="h-3.5 w-3.5" />
            <span>翻译</span>
          </button>
          <span className="h-3.5 w-px bg-line" aria-hidden="true" />
          <button
            type="button"
            onClick={() => void triggerQuickFollowUp("explain")}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 transition-colors hover:bg-accent-soft hover:text-accent"
          >
            <Lightbulb className="h-3.5 w-3.5" />
            <span>解释</span>
          </button>
        </div>
      ) : null}

      <div className="mx-auto max-w-3xl space-y-6">
        {messages.map((msg) => (
          <MessageRow
            key={msg.id}
            message={msg}
            isLocalStreaming={streamingConversationId === msg.conversationId}
            onAssistantMouseUp={handleAssistantMouseUp}
          />
        ))}
      </div>
    </div>
  );
};

const MessageRow: React.FC<{
  message: Message;
  isLocalStreaming: boolean;
  onAssistantMouseUp: (msgId: string, el: HTMLElement) => void;
}> = ({ message, isLocalStreaming, onAssistantMouseUp }) => {
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const [reasoningOpen, setReasoningOpen] = useState(false);

  if (message.role === "user") {
    return (
      <article className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-line/60 bg-canvas-subtle/90 px-4 py-2.5 text-ink">
          {message.quote ? (
            <div className="mb-2 flex items-start gap-1.5 rounded-lg border-l-2 border-accent/70 bg-canvas-surface/75 px-2.5 py-1.5 text-xs text-ink-secondary">
              <Quote className="mt-0.5 h-3 w-3 shrink-0 text-accent" />
              <span className="line-clamp-3">{message.quote.snippet}</span>
            </div>
          ) : null}

          {message.attachments.length > 0 ? (
            <div className="mb-2 flex flex-wrap gap-2">
              {message.attachments.map((att) => (
                <MessageAttachmentView key={att.id} attachment={att} />
              ))}
            </div>
          ) : null}

          <SafeMarkdown markdown={message.contentMarkdown} />
        </div>
      </article>
    );
  }

  const isRemoteStreamingPlaceholder =
    message.status === "streaming" && !isLocalStreaming && !message.contentMarkdown;

  return (
    <article className="flex justify-start">
      <div
        ref={bubbleRef}
        onMouseUp={() => {
          if (bubbleRef.current) {
            onAssistantMouseUp(message.id, bubbleRef.current);
          }
        }}
        className="w-full px-1 py-1"
      >
        {/* Top Web Search Citations Strip */}
        {message.citations.length > 0 ? (
          <div className="mb-3 flex flex-wrap items-center gap-1.5">
            <Globe className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
            {message.citations.map((cit) => {
              const checkedUrl = SafeHttpUrlSchema.safeParse(cit.url);
              if (!checkedUrl.success) {
                return (
                  <span
                    key={`${cit.index}-${cit.url}`}
                    data-testid="blocked-citation-url"
                    title="链接不可用"
                    className="inline-flex max-w-[220px] items-center gap-1 truncate rounded-full border border-line/70 bg-canvas-subtle/70 px-2 py-0.5 text-[11px] font-medium text-ink-muted"
                  >
                    <span className="font-mono text-[10px]">{cit.index}</span>
                    <span className="truncate">{cit.domain || cit.title}</span>
                  </span>
                );
              }
              return (
                <a
                  key={`${cit.index}-${checkedUrl.data}`}
                  href={checkedUrl.data}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={cit.snippet || cit.title}
                  className="inline-flex max-w-[220px] items-center gap-1 truncate rounded-full border border-line/80 bg-canvas-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
                >
                  <span className="font-mono text-[10px] text-accent">
                    {cit.index}
                  </span>
                  <span className="truncate">{cit.domain || cit.title}</span>
                  <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-50" />
                </a>
              );
            })}
          </div>
        ) : null}

        {/* Default-Collapsed Reasoning Trace */}
        {message.reasoning ? (
          <div className="mb-3">
            <button
              type="button"
              aria-expanded={reasoningOpen}
              aria-label={reasoningOpen ? "思考过程（点击收起）" : "思考过程（点击展开）"}
              onClick={() => setReasoningOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-ink-muted transition-colors hover:bg-canvas-subtle hover:text-ink-secondary"
            >
              {reasoningOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <span>思考过程</span>
            </button>
            {reasoningOpen ? (
              <div className="mt-1.5 border-l-2 border-line pl-3 py-0.5 text-xs leading-relaxed text-ink-secondary whitespace-pre-wrap">
                {message.reasoning}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Cross-device `status: 'streaming'` placeholder (CONTRACT §1.2) */}
        {isRemoteStreamingPlaceholder ? (
          <div
            data-testid="remote-streaming-placeholder"
            className="flex items-center gap-2 py-1 text-xs text-ink-muted"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
            <span>其他设备生成中…</span>
          </div>
        ) : message.contentMarkdown ? (
          <SafeMarkdown markdown={message.contentMarkdown} />
        ) : message.status === "streaming" ? (
          <div className="flex items-center gap-2 py-1 text-xs text-ink-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
            <span>生成中…</span>
          </div>
        ) : null}

        {message.status === "error" && message.errorMessage ? (
          <div
            role="alert"
            className="mt-2.5 flex items-center gap-2 rounded-xl border border-red-500/25 bg-red-500/[0.07] px-3 py-2 text-xs text-red-600 dark:text-red-400"
          >
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{message.errorMessage}</span>
          </div>
        ) : null}

        {message.modelId ? (
          <div className="mt-2 text-[11px] font-mono text-ink-muted/75">
            {message.modelId}
          </div>
        ) : null}
      </div>
    </article>
  );
};

const MessageAttachmentView: React.FC<{ attachment: Attachment }> = ({
  attachment,
}) => {
  const [signedUrl, setSignedUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (attachment.kind === "image" && attachment.status === "ready") {
      getActiveBackendAdapter()
        .getAttachmentReadUrl(attachment.id)
        .then((res) => {
          const checked = SafeHttpUrlSchema.safeParse(res.url);
          if (!cancelled && checked.success) {
            setSignedUrl(checked.data);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [attachment.id, attachment.kind, attachment.status]);

  if (attachment.kind === "image") {
    return signedUrl ? (
      <a
        href={signedUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="block overflow-hidden rounded-xl border border-line/80"
      >
        <img
          src={signedUrl}
          alt={attachment.filename}
          className="max-h-48 max-w-[240px] object-cover"
        />
      </a>
    ) : (
      <span className="inline-flex items-center gap-1.5 rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1 text-xs text-ink-secondary">
        <ImageIcon className="h-3.5 w-3.5 text-ink-muted" />
        <span className="max-w-[180px] truncate">{attachment.filename}</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 rounded-lg border border-line/80 bg-canvas-surface px-2.5 py-1.5 text-xs text-ink">
      <FileText className="h-3.5 w-3.5 text-ink-secondary" />
      <span className="max-w-[180px] truncate font-medium">{attachment.filename}</span>
    </span>
  );
};
