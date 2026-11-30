import {
  Check,
  Clock,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Pin,
  Search,
  Settings,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import React, { useEffect, useState } from "react";
import {
  formatRemainingSelectionTtl,
  selectActiveChatConversations,
  selectActiveSelectionConversations,
} from "../../services/index.js";
import { useAppStore } from "../../store/app-store.js";

export const WorkspaceSidebar: React.FC = () => {
  const user = useAppStore((s) => s.user);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const sidebarTab = useAppStore((s) => s.sidebarTab);
  const sidebarSearch = useAppStore((s) => s.sidebarSearch);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const sync = useAppStore((s) => s.sync);

  const setSidebarTab = useAppStore((s) => s.setSidebarTab);
  const setSidebarSearch = useAppStore((s) => s.setSidebarSearch);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const createNewChat = useAppStore((s) => s.createNewChat);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const promoteSelectionConversation = useAppStore(
    (s) => s.promoteSelectionConversation,
  );
  const openSettings = useAppStore((s) => s.openSettings);

  const [nowTick, setNowTick] = useState(Date.now());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);

  const serverNow = nowTick + sync.serverTimeOffsetMs;
  const query = sidebarSearch.trim().toLowerCase();

  const chatList = selectActiveChatConversations(sync.conversations).filter((c) =>
    query ? c.title.toLowerCase().includes(query) : true,
  );
  const selectionList = selectActiveSelectionConversations(
    sync.conversations,
    serverNow,
  ).filter((c) => (query ? c.title.toLowerCase().includes(query) : true));

  return (
    <aside
      aria-label="对话侧边栏"
      className="flex h-full w-[260px] flex-col border-r border-line/80 bg-canvas-subtle/75 select-none"
    >
      {/* Brand + New Chat Header */}
      <div className="flex h-12 shrink-0 items-center justify-between px-3">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-lg bg-accent text-white">
            <Sparkles className="h-3.5 w-3.5" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-ink">
            OmniSpark
          </span>
          <span
            title={
              wsStatus === "connected"
                ? "已同步"
                : wsStatus === "connecting"
                  ? "连接中"
                  : "离线"
            }
            className={`h-1.5 w-1.5 rounded-full ${
              wsStatus === "connected"
                ? "bg-emerald-500"
                : wsStatus === "connecting"
                  ? "bg-amber-400"
                  : "bg-ink-muted/50"
            }`}
          />
        </div>
        <button
          id="btn-new-chat"
          type="button"
          onClick={createNewChat}
          className="inline-flex items-center gap-1 rounded-lg border border-line/80 bg-canvas-surface px-2 py-1 text-xs font-medium text-ink transition-colors hover:bg-canvas"
          aria-label="新对话"
        >
          <MessageSquarePlus className="h-3.5 w-3.5 text-ink-secondary" />
          <span>新对话</span>
        </button>
      </div>

      {/* Strict Dual-Tab Isolation */}
      <div className="px-3 pt-1 pb-1.5">
        <div
          role="tablist"
          aria-label="对话分类"
          className="grid grid-cols-2 gap-1 rounded-xl bg-canvas-subtle p-1 text-xs font-medium ring-1 ring-inset ring-line/60"
        >
          <button
            id="sidebar-tab-chat"
            type="button"
            role="tab"
            aria-selected={sidebarTab === "chat"}
            onClick={() => setSidebarTab("chat")}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-1 transition-all ${
              sidebarTab === "chat"
                ? "bg-canvas-surface text-ink shadow-sm"
                : "text-ink-secondary hover:text-ink"
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>对话</span>
            <span className="text-[10px] text-ink-muted tabular-nums">
              {chatList.length}
            </span>
          </button>

          <button
            id="sidebar-tab-selection"
            type="button"
            role="tab"
            aria-selected={sidebarTab === "selection"}
            onClick={() => setSidebarTab("selection")}
            className={`flex items-center justify-center gap-1.5 rounded-lg py-1 transition-all ${
              sidebarTab === "selection"
                ? "bg-canvas-surface text-ink shadow-sm"
                : "text-ink-secondary hover:text-ink"
            }`}
          >
            <Clock className="h-3.5 w-3.5" />
            <span>划词</span>
            <span className="text-[10px] text-ink-muted tabular-nums">
              {selectionList.length}
            </span>
          </button>
        </div>
      </div>

      {/* Search Box */}
      <div className="px-3 py-1.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-ink-muted" />
          <input
            id="sidebar-search-input"
            type="search"
            value={sidebarSearch}
            onChange={(e) => setSidebarSearch(e.target.value)}
            placeholder="搜索…"
            className="w-full rounded-lg border border-line/80 bg-canvas-surface py-1.5 pl-8 pr-2.5 text-xs text-ink placeholder:text-ink-muted/80 focus:border-accent focus:outline-none"
          />
        </div>
      </div>

      {/* Scrollable List */}
      <div className="flex-1 overflow-y-auto px-2 py-1.5 space-y-0.5">
        {sidebarTab === "chat" ? (
          chatList.length === 0 ? (
            <div className="px-3 py-10 text-center text-xs text-ink-muted">
              暂无对话
            </div>
          ) : (
            chatList.map((conv) => {
              const isSelected = conv.id === activeConversationId;
              const isEditing = editingId === conv.id;
              const isConfirmDelete = confirmDeleteId === conv.id;

              return (
                <div
                  key={conv.id}
                  data-testid={`chat-item-${conv.id}`}
                  className={`group rounded-lg px-2.5 py-2 transition-colors ${
                    isSelected
                      ? "bg-canvas-surface text-ink shadow-sm ring-1 ring-inset ring-line/70"
                      : "text-ink-secondary hover:bg-canvas-surface/65 hover:text-ink"
                  }`}
                >
                  {isEditing ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        autoFocus
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void renameConversation(conv.id, editDraft);
                            setEditingId(null);
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                          }
                        }}
                        className="min-w-0 flex-1 rounded border border-accent bg-canvas px-2 py-0.5 text-xs text-ink focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          void renameConversation(conv.id, editDraft);
                          setEditingId(null);
                        }}
                        className="rounded p-1 text-emerald-600 hover:bg-canvas-subtle"
                        aria-label="保存重命名"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded p-1 text-ink-muted hover:bg-canvas-subtle"
                        aria-label="取消重命名"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : isConfirmDelete ? (
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate text-red-600 dark:text-red-400">
                        删除后无法恢复
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            void deleteConversation(conv.id);
                            setConfirmDeleteId(null);
                          }}
                          className="rounded-md bg-red-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-red-700"
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-md px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-canvas-subtle"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => selectConversation(conv.id)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {conv.pinned ? (
                          <Pin className="h-3 w-3 shrink-0 fill-accent text-accent" />
                        ) : null}
                        <span className="truncate text-xs font-medium">
                          {conv.title || "无标题"}
                        </span>
                      </button>

                      <div className="hidden items-center gap-0.5 group-hover:flex">
                        <button
                          type="button"
                          title={conv.pinned ? "取消置顶" : "置顶"}
                          aria-label={conv.pinned ? "取消置顶" : "置顶"}
                          onClick={() => void togglePinConversation(conv.id)}
                          className="rounded p-1 text-ink-muted hover:bg-canvas-subtle hover:text-ink"
                        >
                          <Pin className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="重命名"
                          aria-label="重命名"
                          onClick={() => {
                            setEditDraft(conv.title);
                            setEditingId(conv.id);
                          }}
                          className="rounded p-1 text-ink-muted hover:bg-canvas-subtle hover:text-ink"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="删除"
                          aria-label="删除"
                          onClick={() => setConfirmDeleteId(conv.id)}
                          className="rounded p-1 text-ink-muted hover:bg-red-500/10 hover:text-red-500"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )
        ) : selectionList.length === 0 ? (
          <div className="px-3 py-10 text-center text-xs text-ink-muted">
            暂无划词记录
          </div>
        ) : (
          selectionList.map((sel) => {
            const isSelected = sel.id === activeConversationId;
            const ttlText = formatRemainingSelectionTtl(sel.expiresAt, serverNow);
            const isExpiringSoon =
              sel.expiresAt !== null && sel.expiresAt - serverNow < 12 * 3_600_000;

            return (
              <div
                key={sel.id}
                data-testid={`selection-item-${sel.id}`}
                className={`rounded-xl p-2.5 transition-colors ${
                  isSelected
                    ? "bg-canvas-surface shadow-sm ring-1 ring-inset ring-line/80"
                    : "hover:bg-canvas-surface/70"
                }`}
              >
                <button
                  type="button"
                  onClick={() => selectConversation(sel.id)}
                  className="w-full text-left"
                >
                  <div className="line-clamp-2 text-xs font-medium text-ink">
                    {sel.title}
                  </div>
                </button>

                <div className="mt-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] tabular-nums">
                    <span
                      className={`rounded-md px-1.5 py-0.5 font-medium ${
                        isExpiringSoon
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          : "bg-canvas-subtle text-ink-muted"
                      }`}
                    >
                      {ttlText}
                    </span>
                    {sel.sourceApp ? (
                      <span className="max-w-[68px] truncate text-ink-muted">
                        {sel.sourceApp}
                      </span>
                    ) : null}
                  </div>

                  <button
                    type="button"
                    data-testid={`promote-btn-${sel.id}`}
                    onClick={() => void promoteSelectionConversation(sel.id)}
                    className="inline-flex shrink-0 items-center rounded-md bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent hover:text-white"
                  >
                    续聊
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer User Profile + Settings Trigger */}
      <div className="border-t border-line/70 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-ink">
              {user?.displayName ?? "未登录"}
            </div>
            <div className="truncate text-[11px] text-ink-muted">
              {user?.role === "admin" ? "管理员" : "成员"}
            </div>
          </div>
          <button
            id="btn-open-settings"
            type="button"
            onClick={() => openSettings("account")}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-ink-secondary transition-colors hover:bg-canvas-surface hover:text-ink"
            aria-label="设置"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>设置</span>
          </button>
        </div>
      </div>
    </aside>
  );
};
