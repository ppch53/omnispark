import Color from "@tiptap/extension-color";
import Highlight from "@tiptap/extension-highlight";
import Link from "@tiptap/extension-link";
import Placeholder from "@tiptap/extension-placeholder";
import TextStyle from "@tiptap/extension-text-style";
import Underline from "@tiptap/extension-underline";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  Bold,
  Brain,
  Code,
  FileCode2,
  FileText,
  Globe,
  Heading2,
  Highlighter,
  Image as ImageIcon,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Palette,
  Paperclip,
  Quote,
  Send,
  Square,
  Strikethrough,
  Underline as UnderlineIcon,
  X,
} from "lucide-react";
import React, { useRef, useState } from "react";
import { sessionStorageVault } from "../../lib/local-vault.js";
import {
  extractPlainTextFromRichDoc,
  prepareTiptapJsonForSend,
  sanitizeLinkHref,
} from "../../lib/rich-text.js";
import { useAppStore } from "../../store/app-store.js";

const TEXT_HEX_SWATCHES = [
  { label: "默认", hex: null },
  { label: "深海蓝", hex: "#0F6CBD" },
  { label: "翡翠绿", hex: "#0F7B6C" },
  { label: "琥珀橙", hex: "#C25E00" },
  { label: "绯红", hex: "#C42B1C" },
] as const;

const HIGHLIGHT_HEX_SWATCHES = [
  { label: "清除高亮", hex: null },
  { label: "暖黄", hex: "#FEF08A" },
  { label: "晴空蓝", hex: "#BAE6FD" },
  { label: "薄荷绿", hex: "#BBF7D0" },
  { label: "珊瑚粉", hex: "#FECDD3" },
] as const;

export const RichComposer: React.FC = () => {
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const providers = useAppStore((s) => s.providers);
  const selectedProviderId = useAppStore((s) => s.selectedProviderId);
  const selectedModelId = useAppStore((s) => s.selectedModelId);
  const reasoningEffort = useAppStore((s) => s.reasoningEffort);
  const webSearchEnabled = useAppStore((s) => s.webSearchEnabled);
  const composerQuote = useAppStore((s) => s.composerQuote);
  const composerAttachments = useAppStore((s) => s.composerAttachments);
  const streamingAbort = useAppStore((s) => s.streamingAbort);

  const setSelectedProviderModel = useAppStore((s) => s.setSelectedProviderModel);
  const setReasoningEffort = useAppStore((s) => s.setReasoningEffort);
  const setWebSearchEnabled = useAppStore((s) => s.setWebSearchEnabled);
  const setComposerQuote = useAppStore((s) => s.setComposerQuote);
  const uploadComposerFile = useAppStore((s) => s.uploadComposerFile);
  const removeComposerAttachment = useAppStore((s) => s.removeComposerAttachment);
  const sendRichMessage = useAppStore((s) => s.sendRichMessage);
  const stopActiveStream = useAppStore((s) => s.stopActiveStream);
  const showToast = useAppStore((s) => s.showToast);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [showColorMenu, setShowColorMenu] = useState(false);
  const [showHighlightMenu, setShowHighlightMenu] = useState(false);
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  const currentProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0] ?? null;
  const currentModel =
    currentProvider?.models.find((m) => m.id === selectedModelId) ??
    currentProvider?.models[0] ??
    null;

  const submitCurrentEditorRef = useRef<() => void>(() => undefined);

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4] },
      }),
      Underline,
      TextStyle,
      Color,
      Highlight.configure({ multicolor: true }),
      Link.configure({
        openOnClick: false,
        autolink: true,
        validate: (href) => sanitizeLinkHref(href) !== null,
      }),
      Placeholder.configure({
        placeholder: "输入消息…",
      }),
    ],
    editorProps: {
      handlePaste(_view, event) {
        const items = event.clipboardData?.items;
        if (!items) return false;
        const files: File[] = [];
        for (const item of Array.from(items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f && f.type.startsWith("image/")) {
              files.push(f);
            }
          }
        }
        if (files.length > 0) {
          event.preventDefault();
          for (const f of files) {
            void uploadComposerFile(f);
          }
          return true;
        }
        return false;
      },
      handleKeyDown(_view, event) {
        if (
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.isComposing &&
          !event.altKey
        ) {
          // Allow normal Enter inside lists or codeBlocks when desired unless Cmd/Ctrl+Enter,
          // or send directly on Enter in normal paragraphs
          if (_view.state.selection.$from.parent.type.name === "codeBlock" && !event.metaKey && !event.ctrlKey) {
            return false;
          }
          event.preventDefault();
          submitCurrentEditorRef.current();
          return true;
        }
        return false;
      },
    },
    onUpdate({ editor: ed }) {
      const uid = useAppStore.getState().user?.id;
      if (!uid) return;
      const key = activeConversationId ?? "__new__";
      sessionStorageVault.setDraft(uid, key, ed.getText());
    },
  });

  const handleSubmit = async () => {
    if (!editor || streamingAbort) return;
    const hasUploading = composerAttachments.some(
      (c) => c.stage !== "ready" && c.stage !== "error",
    );
    if (hasUploading) {
      showToast("info", "附件上传中");
      return;
    }

    try {
      const normalizedDoc = prepareTiptapJsonForSend(editor.getJSON());
      const plain = extractPlainTextFromRichDoc(normalizedDoc);
      const hasReadyAtt = composerAttachments.some((c) => c.stage === "ready");
      if (!plain && !hasReadyAtt) return;

      editor.commands.clearContent(true);
      await sendRichMessage({ richDoc: normalizedDoc });
    } catch (err) {
      showToast(
        "error",
        err instanceof Error ? `内容格式无效：${err.message}` : "内容格式无效",
      );
    }
  };

  submitCurrentEditorRef.current = () => {
    void handleSubmit();
  };

  const applySafeLink = () => {
    if (!editor) return;
    if (!linkDraft.trim()) {
      editor.chain().focus().unsetLink().run();
      setLinkPopoverOpen(false);
      return;
    }
    const safe = sanitizeLinkHref(linkDraft);
    if (!safe) {
      showToast("error", "仅支持 http(s) 或 mailto 安全协议");
      return;
    }
    editor
      .chain()
      .focus()
      .extendMarkRange("link")
      .setLink({ href: safe, target: "_blank", rel: "noopener noreferrer" })
      .run();
    setLinkDraft("");
    setLinkPopoverOpen(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer.files);
    for (const file of files) {
      void uploadComposerFile(file);
    }
  };

  return (
    <section
      aria-label="消息输入区"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingOver(true);
      }}
      onDragLeave={() => setIsDraggingOver(false)}
      onDrop={handleDrop}
      className={`mx-auto w-full max-w-3xl rounded-2xl border bg-canvas-surface shadow-soft transition-colors focus-within:border-line-strong ${
        isDraggingOver ? "border-accent ring-2 ring-accent/20" : "border-line/90"
      }`}
    >
      {/* Top Quote Follow-up Banner */}
      {composerQuote ? (
        <div
          data-testid="composer-quote-banner"
          className="flex items-start justify-between gap-2 border-b border-line/70 bg-canvas-subtle/60 px-3.5 py-2 text-xs"
        >
          <div className="flex items-start gap-2 overflow-hidden">
            <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <div className="line-clamp-2 text-ink-secondary">
              {composerQuote.snippet}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setComposerQuote(null)}
            className="rounded-md p-0.5 text-ink-muted hover:bg-canvas-subtle hover:text-ink"
            aria-label="移除引用"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : null}

      {/* R2 Attachment Upload Chips */}
      {composerAttachments.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 border-b border-line/70 px-3.5 py-2">
          {composerAttachments.map((chip) => (
            <div
              key={chip.tempId}
              data-testid={`attachment-chip-${chip.stage}`}
              className={`inline-flex items-center gap-2 rounded-lg border px-2 py-1 text-xs ${
                chip.stage === "error"
                  ? "border-red-500/35 bg-red-500/[0.08] text-red-600 dark:text-red-400"
                  : "border-line/80 bg-canvas-subtle/70 text-ink"
              }`}
            >
              {chip.kind === "image" ? (
                chip.previewUrl ? (
                  <img
                    src={chip.previewUrl}
                    alt={chip.filename}
                    className="h-5 w-5 rounded object-cover"
                  />
                ) : (
                  <ImageIcon className="h-3.5 w-3.5 text-ink-secondary" />
                )
              ) : (
                <FileText className="h-3.5 w-3.5 text-ink-secondary" />
              )}
              <span className="max-w-[150px] truncate font-medium">{chip.filename}</span>
              <span className="text-[11px] text-ink-muted tabular-nums">
                {chip.stage === "ready"
                  ? `${Math.max(1, Math.round(chip.sizeBytes / 1024))} KB`
                  : chip.stage === "error"
                    ? chip.error ?? "失败"
                    : chip.stage === "compressing" || chip.stage === "verifying"
                      ? "处理中"
                      : "上传中"}
              </span>
              {chip.stage !== "ready" && chip.stage !== "error" ? (
                <Loader2 className="h-3 w-3 animate-spin text-accent" />
              ) : null}
              <button
                type="button"
                onClick={() => removeComposerAttachment(chip.tempId)}
                className="rounded p-0.5 text-ink-muted hover:text-ink"
                aria-label={`移除附件 ${chip.filename}`}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {/* Quiet WYSIWYG Formatting Strip (Strictly aligned with RichDocJsonSchema!) */}
      <div
        role="toolbar"
        aria-label="格式工具栏"
        className="relative flex flex-wrap items-center gap-0.5 border-b border-line/50 px-2.5 py-1 text-ink-muted"
      >
        <ToolbarIconButton
          active={Boolean(editor?.isActive("bold"))}
          onClick={() => editor?.chain().focus().toggleBold().run()}
          label="加粗"
        >
          <Bold className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("italic"))}
          onClick={() => editor?.chain().focus().toggleItalic().run()}
          label="斜体"
        >
          <Italic className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("underline"))}
          onClick={() => editor?.chain().focus().toggleUnderline().run()}
          label="下划线"
        >
          <UnderlineIcon className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("strike"))}
          onClick={() => editor?.chain().focus().toggleStrike().run()}
          label="删除线"
        >
          <Strikethrough className="h-3.5 w-3.5" />
        </ToolbarIconButton>

        <span className="mx-1 h-3.5 w-px bg-line/70" aria-hidden="true" />

        <ToolbarIconButton
          active={Boolean(editor?.isActive("heading", { level: 2 }))}
          onClick={() => editor?.chain().focus().toggleHeading({ level: 2 }).run()}
          label="标题"
        >
          <Heading2 className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("bulletList"))}
          onClick={() => editor?.chain().focus().toggleBulletList().run()}
          label="无序列表"
        >
          <List className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("orderedList"))}
          onClick={() => editor?.chain().focus().toggleOrderedList().run()}
          label="有序列表"
        >
          <ListOrdered className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("blockquote"))}
          onClick={() => editor?.chain().focus().toggleBlockquote().run()}
          label="引用"
        >
          <Quote className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("code"))}
          onClick={() => editor?.chain().focus().toggleCode().run()}
          label="行内代码"
        >
          <Code className="h-3.5 w-3.5" />
        </ToolbarIconButton>
        <ToolbarIconButton
          active={Boolean(editor?.isActive("codeBlock"))}
          onClick={() => editor?.chain().focus().toggleCodeBlock().run()}
          label="代码块"
        >
          <FileCode2 className="h-3.5 w-3.5" />
        </ToolbarIconButton>

        <span className="mx-1 h-3.5 w-px bg-line/70" aria-hidden="true" />

        {/* 6-digit Hex Text Color Swatches */}
        <div className="relative">
          <ToolbarIconButton
            active={showColorMenu}
            onClick={() => {
              setShowColorMenu((v) => !v);
              setShowHighlightMenu(false);
              setLinkPopoverOpen(false);
            }}
            label="文字颜色"
          >
            <Palette className="h-3.5 w-3.5" />
          </ToolbarIconButton>
          {showColorMenu ? (
            <div className="absolute left-0 bottom-9 z-30 flex items-center gap-1.5 rounded-xl border border-line bg-canvas-elevated p-2 shadow-floating">
              {TEXT_HEX_SWATCHES.map((sw) => (
                <button
                  key={sw.label}
                  type="button"
                  title={sw.label}
                  aria-label={sw.label}
                  onClick={() => {
                    if (sw.hex) editor?.chain().focus().setColor(sw.hex).run();
                    else editor?.chain().focus().unsetColor().run();
                    setShowColorMenu(false);
                  }}
                  className="h-5 w-5 rounded-full border border-line transition-transform hover:scale-110"
                  style={{ backgroundColor: sw.hex ?? "transparent" }}
                />
              ))}
            </div>
          ) : null}
        </div>

        {/* 6-digit Hex Highlight Swatches */}
        <div className="relative">
          <ToolbarIconButton
            active={showHighlightMenu}
            onClick={() => {
              setShowHighlightMenu((v) => !v);
              setShowColorMenu(false);
              setLinkPopoverOpen(false);
            }}
            label="背景高亮"
          >
            <Highlighter className="h-3.5 w-3.5" />
          </ToolbarIconButton>
          {showHighlightMenu ? (
            <div className="absolute left-0 bottom-9 z-30 flex items-center gap-1.5 rounded-xl border border-line bg-canvas-elevated p-2 shadow-floating">
              {HIGHLIGHT_HEX_SWATCHES.map((sw) => (
                <button
                  key={sw.label}
                  type="button"
                  title={sw.label}
                  aria-label={sw.label}
                  onClick={() => {
                    if (sw.hex) {
                      editor?.chain().focus().toggleHighlight({ color: sw.hex }).run();
                    } else {
                      editor?.chain().focus().unsetHighlight().run();
                    }
                    setShowHighlightMenu(false);
                  }}
                  className="h-5 w-5 rounded-full border border-line transition-transform hover:scale-110"
                  style={{ backgroundColor: sw.hex ?? "transparent" }}
                />
              ))}
            </div>
          ) : null}
        </div>

        {/* Safe Link Popover */}
        <div className="relative">
          <ToolbarIconButton
            active={Boolean(editor?.isActive("link")) || linkPopoverOpen}
            onClick={() => {
              const prevHref = (editor?.getAttributes("link").href as string | undefined) ?? "";
              setLinkDraft(prevHref);
              setLinkPopoverOpen((v) => !v);
              setShowColorMenu(false);
              setShowHighlightMenu(false);
            }}
            label="插入安全链接"
          >
            <Link2 className="h-3.5 w-3.5" />
          </ToolbarIconButton>
          {linkPopoverOpen ? (
            <div className="absolute left-0 bottom-9 z-30 flex w-72 items-center gap-1.5 rounded-xl border border-line bg-canvas-elevated p-2 shadow-floating">
              <input
                type="url"
                value={linkDraft}
                onChange={(e) => setLinkDraft(e.target.value)}
                placeholder="https://example.com"
                className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2.5 py-1 text-xs text-ink focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                onClick={applySafeLink}
                className="rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-white hover:bg-accent-hover"
              >
                确定
              </button>
            </div>
          ) : null}
        </div>

        {/* Attachment File Picker */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.docx,.txt,.md"
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            for (const f of files) {
              void uploadComposerFile(f);
            }
            e.target.value = "";
          }}
        />
        <ToolbarIconButton
          active={false}
          onClick={() => fileInputRef.current?.click()}
          label="添加附件"
        >
          <Paperclip className="h-3.5 w-3.5" />
        </ToolbarIconButton>
      </div>

      {/* Tiptap ProseMirror Content Area */}
      <div className="omnispark-tiptap px-3.5 py-2.5">
        <EditorContent editor={editor} />
      </div>

      {/* Bottom Controls: Web Search Toggle + Provider/Model Switcher + Reasoning Effort + Send/Stop */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-1 pb-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Web Search Toggle */}
          <button
            id="btn-toggle-web-search"
            type="button"
            aria-pressed={webSearchEnabled}
            onClick={() => setWebSearchEnabled(!webSearchEnabled)}
            className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
              webSearchEnabled
                ? "border-accent/30 bg-accent-soft text-accent"
                : "border-transparent bg-canvas-subtle/70 text-ink-secondary hover:bg-canvas-subtle hover:text-ink"
            }`}
          >
            <Globe className="h-3.5 w-3.5" />
            <span>联网</span>
          </button>

          {/* Provider + Model Selector */}
          <select
            id="composer-model-selector"
            aria-label="选择渠道与模型"
            value={
              currentProvider && currentModel
                ? `${currentProvider.id}::${currentModel.id}`
                : ""
            }
            onChange={(e) => {
              const [pid, mid] = e.target.value.split("::");
              if (pid && mid) setSelectedProviderModel(pid, mid);
            }}
            className="h-7 max-w-[220px] truncate rounded-lg border border-transparent bg-canvas-subtle/70 px-2.5 text-xs font-medium text-ink transition-colors hover:bg-canvas-subtle focus:border-accent focus:outline-none"
          >
            {providers.map((prov) => (
              <optgroup
                key={prov.id}
                label={`${prov.name} · ${
                  prov.isShared
                    ? "共享"
                    : prov.routeMode === "direct"
                      ? "直连"
                      : "代理"
                }`}
              >
                {prov.models.map((mod) => (
                  <option key={`${prov.id}::${mod.id}`} value={`${prov.id}::${mod.id}`}>
                    {mod.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          {currentProvider?.isShared ? (
            <span className="inline-flex h-5 items-center rounded-md bg-emerald-500/10 px-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
              共享
            </span>
          ) : null}

          {/* Reasoning Effort Selector (Only when active model supportsReasoning!) */}
          {currentModel?.supportsReasoning ? (
            <div className="inline-flex h-7 items-center gap-1 rounded-lg bg-canvas-subtle/70 px-2 text-xs text-ink-secondary">
              <Brain className="h-3.5 w-3.5 text-ink-muted" />
              <select
                id="composer-reasoning-effort"
                aria-label="思考强度"
                value={reasoningEffort}
                onChange={(e) =>
                  setReasoningEffort(e.target.value as "low" | "medium" | "high")
                }
                className="bg-transparent text-xs font-medium text-ink focus:outline-none"
              >
                <option value="low">轻量</option>
                <option value="medium">标准</option>
                <option value="high">深度</option>
              </select>
            </div>
          ) : null}
        </div>

        <div>
          {streamingAbort ? (
            <button
              id="btn-stop-generation"
              type="button"
              onClick={stopActiveStream}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-red-600 px-3 text-xs font-medium text-white transition-colors hover:bg-red-700"
            >
              <Square className="h-3 w-3 fill-current" />
              <span>停止</span>
            </button>
          ) : (
            <button
              id="btn-send-message"
              type="button"
              onClick={() => void handleSubmit()}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-white transition-colors hover:bg-accent-hover"
            >
              <Send className="h-3.5 w-3.5" />
              <span>发送</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

const ToolbarIconButton: React.FC<{
  active: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}> = ({ active, onClick, label, children }) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    aria-pressed={active}
    onClick={onClick}
    className={`rounded-md p-1.5 transition-colors ${
      active
        ? "bg-accent-soft text-accent"
        : "text-ink-muted hover:bg-canvas-subtle hover:text-ink"
    }`}
  >
    {children}
  </button>
);
