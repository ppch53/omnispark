import {
  DEFAULT_SELECTION_PRESETS,
  RichDocJsonSchema,
  type AndroidProcessTextEvent,
  type Attachment,
  type Conversation,
  type LaunchContext,
  type MacPermissions,
  type Message,
  type MessageQuote,
  type OAuthProvider,
  type Platform,
  type PlatformCapabilities,
  type ProviderView,
  type ReasoningEffort,
  type RichDocJson,
  type SelectionPreset,
  type UpsertProviderRequest,
  type User,
  type UserPreferences,
  type UserPreferencesPatch,
  type WebCitation,
} from "@omnispark/shared";
import { create } from "zustand";
import {
  computeSha256Hex,
  maybeCompressImage,
  resolveAllowedAttachmentFile,
} from "../lib/attachments.js";
import {
  generatePkcePair,
  legAOAuthVault,
  localDirectKeyVault,
  sessionStorageVault,
} from "../lib/local-vault.js";
import {
  extractPlainTextFromRichDoc,
  plainTextToRichDoc,
  richDocToMarkdown,
} from "../lib/rich-text.js";
import {
  SyncEngine,
  backendAdapter,
  createInitialSyncSnapshot,
  mockBackendInstance,
  nativeBridge,
  type OmniSparkBackendAdapter,
  type RealtimeConnectionHandle,
  type SyncStateSnapshot,
} from "../services/index.js";

export interface UploadingAttachmentChip {
  tempId: string;
  filename: string;
  kind: "image" | "document";
  sizeBytes: number;
  stage: "compressing" | "presigning" | "uploading" | "verifying" | "ready" | "error";
  attachment: Attachment | null;
  previewUrl: string | null;
  error: string | null;
}

export interface AppStoreState {
  booted: boolean;
  authLoading: boolean;
  user: User | null;
  deviceId: string | null;
  wsStatus: "connecting" | "connected" | "disconnected" | "revoked";

  capabilities: PlatformCapabilities;
  launchMode: LaunchContext["mode"];
  macPermissions: MacPermissions;
  activeAndroidProcessText: AndroidProcessTextEvent | null;

  providers: ProviderView[];
  selectedProviderId: string | null;
  selectedModelId: string | null;
  reasoningEffort: ReasoningEffort;
  webSearchEnabled: boolean;

  sidebarTab: "chat" | "selection";
  sidebarSearch: string;
  mobileDrawerOpen: boolean;
  settingsOpen: boolean;
  settingsInitialTab: "account" | "providers" | "selection" | "admin";

  activeConversationId: string | null;
  composerQuote: MessageQuote | null;
  composerAttachments: UploadingAttachmentChip[];
  streamingAbort: AbortController | null;
  streamingConversationId: string | null;

  sync: SyncStateSnapshot;
  toastMessage: { kind: "info" | "error" | "success"; text: string } | null;

  /* Actions */
  boot(customAdapter?: OmniSparkBackendAdapter): Promise<void>;
  showToast(kind: "info" | "error" | "success", text: string): void;
  clearToast(): void;

  startOAuthLogin(provider: OAuthProvider, inviteCode?: string): Promise<void>;
  loginWithAccessKey(accessKey: string, deviceName: string): Promise<void>;
  completeAuthenticatedSession(user: User, deviceId: string): Promise<void>;
  logoutAndPurge(): Promise<void>;
  switchMockAccountRole(role: "admin" | "member"): Promise<void>;

  setLaunchPreviewEnvironment(mode: LaunchContext["mode"], platform: Platform): Promise<void>;
  setSidebarTab(tab: "chat" | "selection"): void;
  setSidebarSearch(q: string): void;
  setMobileDrawerOpen(open: boolean): void;
  openSettings(tab?: "account" | "providers" | "selection" | "admin"): void;
  closeSettings(): void;

  selectConversation(conversationId: string | null): void;
  createNewChat(): void;
  renameConversation(conversationId: string, title: string): Promise<void>;
  togglePinConversation(conversationId: string): Promise<void>;
  deleteConversation(conversationId: string): Promise<void>;

  setSelectedProviderModel(providerId: string, modelId: string): void;
  setReasoningEffort(effort: ReasoningEffort): void;
  setWebSearchEnabled(enabled: boolean): void;
  setComposerQuote(quote: MessageQuote | null): void;

  uploadComposerFile(file: File): Promise<void>;
  removeComposerAttachment(tempId: string): void;

  sendRichMessage(opts: {
    richDoc: RichDocJson;
    overrideConversationId?: string | null;
    overrideQuote?: MessageQuote | null;
  }): Promise<void>;
  stopActiveStream(): void;

  runSelectionStream(opts: {
    text: string;
    preset: SelectionPreset;
    sourcePlatform: Platform;
    sourceApp: string | null;
    existingConversationId?: string | null;
    onChunk?: () => void;
  }): Promise<{ conversationId: string; replyMarkdown: string } | null>;

  promoteSelectionConversation(
    conversationId: string,
    opts?: { fromFloatingSelectionWindow?: boolean },
  ): Promise<Conversation | null>;

  refreshProviders(): Promise<void>;
  saveOwnProvider(
    req: UpsertProviderRequest,
    localDirectApiKey?: string,
  ): Promise<void>;
  removeOwnProvider(providerId: string): Promise<void>;
  updatePreferences(patch: Omit<UserPreferencesPatch, "baseVersion" | "updatedAt">): Promise<void>;
}

let activeSyncEngine: SyncEngine | null = null;
let activeWsHandle: RealtimeConnectionHandle | null = null;
let intentUnlisten: (() => void) | null = null;
let macPermUnlisten: (() => void) | null = null;
let currentAdapter: OmniSparkBackendAdapter = backendAdapter;

const DEFAULT_CAPABILITIES: PlatformCapabilities = {
  platform: "web",
  supportsGlobalSelection: false,
  supportsFloatingMiniToolbar: false,
  supportsProcessTextMenu: false,
  supportsBackgroundSync: true,
  supportsAccessibilityPermission: false,
  appVersion: "0.1.0",
  osVersion: "Web",
};

export const useAppStore = create<AppStoreState>((set, get) => ({
  booted: false,
  authLoading: true,
  user: null,
  deviceId: null,
  wsStatus: "disconnected",

  capabilities: DEFAULT_CAPABILITIES,
  launchMode: "main",
  macPermissions: { accessibility: "granted" },
  activeAndroidProcessText: null,

  providers: [],
  selectedProviderId: null,
  selectedModelId: null,
  reasoningEffort: "medium",
  webSearchEnabled: false,

  sidebarTab: "chat",
  sidebarSearch: "",
  mobileDrawerOpen: false,
  settingsOpen: false,
  settingsInitialTab: "account",

  activeConversationId: null,
  composerQuote: null,
  composerAttachments: [],
  streamingAbort: null,
  streamingConversationId: null,

  sync: createInitialSyncSnapshot(),
  toastMessage: null,

  showToast(kind, text) {
    set({ toastMessage: { kind, text } });
  },

  clearToast() {
    set({ toastMessage: null });
  },

  async boot(customAdapter) {
    if (customAdapter) {
      currentAdapter = customAdapter;
    }

    const [capabilities, launchCtx] = await Promise.all([
      nativeBridge.getPlatformCapabilities(),
      nativeBridge.getLaunchContext(),
    ]);

    let macPermissions: MacPermissions = { accessibility: "granted" };
    if (capabilities.supportsAccessibilityPermission) {
      try {
        macPermissions = await nativeBridge.getMacPermissions();
      } catch {
        macPermissions = { accessibility: "denied" };
      }
    }

    applyWindowTransparencyClass(launchCtx.mode);

    set({
      capabilities,
      launchMode: launchCtx.mode,
      macPermissions,
    });

    // Subscribe to unified native intent queue (`native://intent-queued`)
    intentUnlisten?.();
    const consumeIntents = async () => {
      const intents = await nativeBridge.drainDeduplicatedIntents();
      for (const intent of intents) {
        if (intent.kind === "android_process_text") {
          applyWindowTransparencyClass("process_text_sheet");
          set({
            launchMode: "process_text_sheet",
            activeAndroidProcessText: intent.payload,
          });
        } else if (intent.kind === "open_conversation") {
          applyWindowTransparencyClass("main");
          set({
            launchMode: "main",
            sidebarTab: "chat",
            activeConversationId: intent.payload.conversationId,
          });
        } else if (intent.kind === "oauth_callback") {
          if (!intent.payload.ok) {
            get().showToast(
              "error",
              intent.payload.errorDescription ?? `OAuth 登录取消或失败 (${intent.payload.error})`,
            );
            continue;
          }
          const matchedLegA = legAOAuthVault.consumeMatching(intent.payload.state);
          if (!matchedLegA) {
            // CONTRACT §2.2: MUST reject callback when local initiated state does not match!
            get().showToast("error", "OAuth 回调安全校验未通过（State 不匹配或已超时）");
            continue;
          }
          try {
            const res = await currentAdapter.exchangeAppOAuth({
              code: intent.payload.code,
              codeVerifier: matchedLegA.codeVerifier,
              deviceName: `${matchedLegA.platform.toUpperCase()} App`,
              platform: matchedLegA.platform,
            });
            await get().completeAuthenticatedSession(res.user, res.deviceId);
          } catch (err) {
            get().showToast(
              "error",
              err instanceof Error ? err.message : "OAuth 令牌兑换失败",
            );
          }
        }
      }
    };
    intentUnlisten = nativeBridge.onIntentQueued(() => {
      void consumeIntents();
    });
    await consumeIntents();

    macPermUnlisten?.();
    macPermUnlisten = nativeBridge.onMacPermissionChanged((perm) => {
      set({ macPermissions: perm });
    });

    try {
      const me = await currentAdapter.getMe();
      if (me) {
        await get().completeAuthenticatedSession(me.user, me.deviceId);
      } else {
        set({ authLoading: false, booted: true });
      }
    } catch {
      set({ authLoading: false, booted: true });
    }

    // Auto-seed sample payload when opened directly via ?view=process_text_sheet in browser preview
    if (
      get().launchMode === "process_text_sheet" &&
      !get().activeAndroidProcessText
    ) {
      nativeBridge.triggerSimulatedAndroidProcessText();
    }
  },

  async completeAuthenticatedSession(user, deviceId) {
    // Tear down any previous sync/WS handles cleanly
    activeWsHandle?.disconnect();
    activeWsHandle = null;

    const cachedSnapshot = sessionStorageVault.getSyncSnapshot<SyncStateSnapshot>();
    const engine = new SyncEngine(
      currentAdapter,
      (snap) => {
        sessionStorageVault.setSyncSnapshot(snap);
        if (snap.preferences?.theme) {
          applyDocumentTheme(snap.preferences.theme);
        }
        set((prev) => {
          let nextConvId = prev.activeConversationId;
          if (!nextConvId || !snap.conversations[nextConvId]) {
            const firstChat = Object.values(snap.conversations)
              .filter((c) => c.type === "chat" && c.deletedAt === null)
              .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)[0];
            nextConvId = firstChat?.id ?? null;
          }
          return {
            sync: snap,
            activeConversationId: nextConvId,
          };
        });
      },
      cachedSnapshot,
    );
    activeSyncEngine = engine;

    set({
      user,
      deviceId,
      authLoading: false,
      booted: true,
      sync: engine.getSnapshot(),
    });

    await get().refreshProviders();

    activeWsHandle = currentAdapter.connectRealtime({
      onStatusChange: (status) => {
        set({ wsStatus: status });
        if (status === "revoked") {
          void get().logoutAndPurge();
          get().showToast("error", "当前设备会话已被吊销或账号已停用，已安全清理本地缓存");
        }
      },
      onFrame: (frame) => {
        if (frame.type === "auth:ok") {
          void engine.handleAuthOk(frame);
        } else if (frame.type === "sync:delta") {
          void engine.handleWsDelta(frame).then(() => {
            activeWsHandle?.sendAck(engine.getSnapshot().localCursor);
          });
        } else if (frame.type === "sync:hint") {
          void engine.handleWsHint();
        } else if (frame.type === "providers:changed") {
          void get().refreshProviders();
        }
      },
    });
  },

  async startOAuthLogin(provider, inviteCode) {
    const { capabilities } = get();
    const cleanInvite = inviteCode?.trim() || undefined;

    if (currentAdapter.isMock) {
      try {
        currentAdapter.buildOAuthStartUrl(provider, {
          platform: capabilities.platform,
          redirect: "web",
          codeChallengeMethod: "S256",
          ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
        });
        const me = await currentAdapter.getMe();
        if (me) {
          await get().completeAuthenticatedSession(me.user, me.deviceId);
          get().showToast("success", `已通过 ${provider === "github" ? "GitHub" : "Google"} 登录`);
        }
      } catch (err) {
        get().showToast("error", err instanceof Error ? err.message : "OAuth 登录失败");
      }
      return;
    }

    if (capabilities.platform === "web") {
      const url = currentAdapter.buildOAuthStartUrl(provider, {
        platform: "web",
        redirect: "web",
        codeChallengeMethod: "S256",
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
      });
      window.location.assign(url);
      return;
    }

    const { codeVerifier, codeChallenge, state } = await generatePkcePair();
    const appCallbackMode =
      capabilities.platform === "android"
        ? "app_link"
        : capabilities.platform === "ios"
          ? "custom_scheme"
          : "custom_scheme";
    legAOAuthVault.save({
      provider,
      state,
      codeVerifier,
      platform: capabilities.platform,
      appCallbackMode,
    });
    const url = currentAdapter.buildOAuthStartUrl(provider, {
      platform: capabilities.platform,
      redirect: "app",
      codeChallenge,
      codeChallengeMethod: "S256",
      state,
      appCallbackMode,
      ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
    });
    window.open(url, "_blank", "noopener,noreferrer");
  },

  async loginWithAccessKey(accessKey, deviceName) {
    const { capabilities } = get();
    const res = await currentAdapter.loginWithAccessKey({
      accessKey: accessKey.trim(),
      deviceName: deviceName.trim() || `${capabilities.platform.toUpperCase()} Client`,
      platform: capabilities.platform,
    });
    await get().completeAuthenticatedSession(res.user, res.deviceId);
  },

  async logoutAndPurge() {
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine = null;

    try {
      await currentAdapter.logout();
    } catch {
      // Ensure local wipe always succeeds even offline
    }
    sessionStorageVault.purgeAllSessionData();

    set({
      user: null,
      deviceId: null,
      wsStatus: "disconnected",
      providers: [],
      selectedProviderId: null,
      selectedModelId: null,
      activeConversationId: null,
      composerQuote: null,
      composerAttachments: [],
      streamingAbort: null,
      streamingConversationId: null,
      settingsOpen: false,
      sync: createInitialSyncSnapshot(),
    });
  },

  async switchMockAccountRole(role) {
    if (!currentAdapter.isMock) return;
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine = null;
    sessionStorageVault.purgeAllSessionData();

    set({
      activeConversationId: null,
      composerQuote: null,
      composerAttachments: [],
      streamingAbort: null,
      streamingConversationId: null,
      sync: createInitialSyncSnapshot(),
    });

    const session = mockBackendInstance.switchMockAccount(role);
    await get().completeAuthenticatedSession(session.user, session.deviceId);
    get().showToast(
      "info",
      role === "admin"
        ? "已切换为管理员账号（林深 Admin）"
        : "已切换为亲友子号（小满 Member · 仅见脱敏共享渠道）",
    );
  },

  async setLaunchPreviewEnvironment(mode, platform) {
    nativeBridge.setSimulatedEnvironment(mode, platform);
    const [capabilities, launchCtx] = await Promise.all([
      nativeBridge.getPlatformCapabilities(),
      nativeBridge.getLaunchContext(),
    ]);
    applyWindowTransparencyClass(launchCtx.mode);
    set({
      capabilities,
      launchMode: launchCtx.mode,
    });
    if (launchCtx.mode === "selection_panel") {
      setTimeout(() => {
        nativeBridge.triggerSimulatedMacSelection();
      }, 40);
    } else if (launchCtx.mode === "process_text_sheet") {
      nativeBridge.triggerSimulatedAndroidProcessText();
    }
  },

  setSidebarTab(tab) {
    set({ sidebarTab: tab });
  },

  setSidebarSearch(q) {
    set({ sidebarSearch: q });
  },

  setMobileDrawerOpen(open) {
    set({ mobileDrawerOpen: open });
  },

  openSettings(tab = "account") {
    set({ settingsOpen: true, settingsInitialTab: tab, mobileDrawerOpen: false });
  },

  closeSettings() {
    set({ settingsOpen: false });
  },

  selectConversation(conversationId) {
    set({
      activeConversationId: conversationId,
      mobileDrawerOpen: false,
      composerQuote: null,
    });
  },

  createNewChat() {
    set({
      sidebarTab: "chat",
      activeConversationId: null,
      composerQuote: null,
      composerAttachments: [],
      mobileDrawerOpen: false,
    });
  },

  async renameConversation(conversationId, title) {
    if (!activeSyncEngine) return;
    const trimmed = title.trim().slice(0, 200);
    if (!trimmed) return;
    const existing = activeSyncEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = activeSyncEngine.getCalibratedServerNow();
    const updated: Conversation = { ...existing, title: trimmed, updatedAt: now };
    activeSyncEngine.stageConversation(updated, {
      id: existing.id,
      baseVersion: existing.version,
      title: trimmed,
      updatedAt: now,
    });
    await activeSyncEngine.flushPushQueue();
  },

  async togglePinConversation(conversationId) {
    if (!activeSyncEngine) return;
    const existing = activeSyncEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = activeSyncEngine.getCalibratedServerNow();
    const nextPinned = !existing.pinned;
    activeSyncEngine.stageConversation(
      { ...existing, pinned: nextPinned, updatedAt: now },
      {
        id: existing.id,
        baseVersion: existing.version,
        pinned: nextPinned,
        updatedAt: now,
      },
    );
    await activeSyncEngine.flushPushQueue();
  },

  async deleteConversation(conversationId) {
    if (!activeSyncEngine) return;
    const existing = activeSyncEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = activeSyncEngine.getCalibratedServerNow();
    activeSyncEngine.stageConversation(
      { ...existing, deletedAt: now, updatedAt: now },
      {
        id: existing.id,
        baseVersion: existing.version,
        deletedAt: now,
        updatedAt: now,
      },
    );
    if (get().activeConversationId === conversationId) {
      set({ activeConversationId: null });
    }
    await activeSyncEngine.flushPushQueue();
  },

  setSelectedProviderModel(providerId, modelId) {
    set({ selectedProviderId: providerId, selectedModelId: modelId });
  },

  setReasoningEffort(effort) {
    set({ reasoningEffort: effort });
  },

  setWebSearchEnabled(enabled) {
    set({ webSearchEnabled: enabled });
  },

  setComposerQuote(quote) {
    set({ composerQuote: quote });
  },

  async uploadComposerFile(file) {
    const check = resolveAllowedAttachmentFile(file);
    if (!check.ok) {
      get().showToast("error", check.error);
      return;
    }

    const { kind, filename } = check.value;
    const tempId = `local-att-${crypto.randomUUID()}`;
    const localPreviewUrl =
      kind === "image" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
        ? (() => {
            try {
              return URL.createObjectURL(file);
            } catch {
              return null;
            }
          })()
        : null;

    const updateChip = (patch: Partial<UploadingAttachmentChip>) => {
      set((state) => ({
        composerAttachments: state.composerAttachments.map((c) =>
          c.tempId === tempId ? { ...c, ...patch } : c,
        ),
      }));
    };

    set((state) => ({
      composerAttachments: [
        ...state.composerAttachments,
        {
          tempId,
          filename,
          kind,
          sizeBytes: file.size,
          stage: kind === "image" ? "compressing" : "presigning",
          attachment: null,
          previewUrl: localPreviewUrl,
          error: null,
        },
      ],
    }));

    try {
      let uploadBlob: Blob = file;
      let finalMime = check.value.mimeType;
      let width: number | undefined;
      let height: number | undefined;

      if (kind === "image") {
        const compressed = await maybeCompressImage(file);
        uploadBlob = compressed.blob;
        finalMime = compressed.mimeType;
        width = compressed.width;
        height = compressed.height;
      }

      updateChip({ stage: "presigning", sizeBytes: uploadBlob.size });
      const sha256 = await computeSha256Hex(uploadBlob);

      const presigned = await currentAdapter.presignAttachment({
        kind,
        filename,
        mimeType: finalMime,
        sizeBytes: uploadBlob.size,
        sha256,
      });

      updateChip({ stage: "uploading" });
      await currentAdapter.uploadStagingBytes(
        presigned.uploadUrl,
        uploadBlob,
        presigned.requiredHeaders,
      );

      updateChip({ stage: "verifying" });
      const completed = await currentAdapter.completeAttachment(
        presigned.attachmentId,
        {
          sha256,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        },
      );

      updateChip({
        stage: "ready",
        attachment: completed.attachment,
      });
    } catch (err) {
      updateChip({
        stage: "error",
        error: err instanceof Error ? err.message : "附件上传失败",
      });
    }
  },

  removeComposerAttachment(tempId) {
    set((state) => ({
      composerAttachments: state.composerAttachments.filter((c) => c.tempId !== tempId),
    }));
  },

  async sendRichMessage({ richDoc, overrideConversationId, overrideQuote }) {
    if (!activeSyncEngine) return;
    const state = get();
    const { user, providers } = state;
    if (!user) return;

    // 1. Validate & normalize RichDocJson strictly via @omnispark/shared
    const normalizedDoc = RichDocJsonSchema.parse(richDoc);
    const contentMarkdown = richDocToMarkdown(normalizedDoc);
    const plainText = extractPlainTextFromRichDoc(normalizedDoc);
    const readyChips = state.composerAttachments.filter(
      (c) => c.stage === "ready" && c.attachment !== null,
    );
    const readyAttachments = readyChips.map((c) => c.attachment!);

    if (!plainText && readyAttachments.length === 0) {
      return;
    }

    const provider =
      providers.find((p) => p.id === state.selectedProviderId) ?? providers[0];
    const model =
      provider?.models.find((m) => m.id === state.selectedModelId) ??
      provider?.models[0];

    if (!provider || !model) {
      get().showToast("error", "暂无可用模型渠道，请先在「设置 → 模型与渠道」配置");
      return;
    }

    const quote = overrideQuote !== undefined ? overrideQuote : state.composerQuote;
    const now = activeSyncEngine.getCalibratedServerNow();

    let convId = overrideConversationId ?? state.activeConversationId;
    let existingConv = convId ? activeSyncEngine.getSnapshot().conversations[convId] : undefined;

    if (!existingConv) {
      convId = `conv-${crypto.randomUUID().slice(0, 12)}`;
      const autoTitle = (plainText || readyAttachments[0]?.filename || "新对话")
        .replace(/\s+/g, " ")
        .slice(0, 48);
      const newConv: Conversation = {
        id: convId,
        type: "chat",
        title: autoTitle,
        providerId: provider.id,
        modelId: model.id,
        pinned: false,
        expiresAt: null,
        promotedAt: null,
        sourcePlatform: state.capabilities.platform,
        sourceApp: null,
        selectionPresetId: null,
        version: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        purgedAt: null,
      };
      activeSyncEngine.stageConversation(newConv, {
        id: newConv.id,
        baseVersion: null,
        createType: "chat",
        title: newConv.title,
        providerId: provider.id,
        modelId: model.id,
        sourcePlatform: state.capabilities.platform,
        updatedAt: now,
      });
      existingConv = newConv;
    }

    const userMsgId = `msg-u-${crypto.randomUUID().slice(0, 12)}`;
    const assistantMsgId = `msg-a-${crypto.randomUUID().slice(0, 12)}`;

    const userMessage: Message = {
      id: userMsgId,
      conversationId: convId!,
      role: "user",
      contentMarkdown: contentMarkdown || `[附件: ${readyAttachments.map((a) => a.filename).join(", ")}]`,
      richDocJson: normalizedDoc,
      quote: quote ?? null,
      attachments: readyAttachments,
      reasoning: null,
      citations: [],
      modelId: null,
      status: "done",
      errorMessage: null,
      version: 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    const assistantPlaceholder: Message = {
      id: assistantMsgId,
      conversationId: convId!,
      role: "assistant",
      contentMarkdown: "",
      richDocJson: null,
      quote: null,
      attachments: [],
      reasoning: null,
      citations: [],
      modelId: model.id,
      status: "streaming",
      errorMessage: null,
      version: 0,
      createdAt: now + 1,
      updatedAt: now + 1,
      deletedAt: null,
    };

    activeSyncEngine.stageMessage(userMessage, {
      id: userMsgId,
      conversationId: convId!,
      baseVersion: null,
      role: "user",
      contentMarkdown: userMessage.contentMarkdown,
      richDocJson: normalizedDoc,
      quote: quote ?? null,
      attachmentIds: readyAttachments.map((a) => a.id),
      status: "done",
      createdAt: now,
      updatedAt: now,
    });

    // CONTRACT §1.2: Sync `status: 'streaming'` placeholder first!
    activeSyncEngine.stageMessage(assistantPlaceholder, {
      id: assistantMsgId,
      conversationId: convId!,
      baseVersion: null,
      role: "assistant",
      contentMarkdown: "",
      modelId: model.id,
      status: "streaming",
      createdAt: now + 1,
      updatedAt: now + 1,
      attachmentIds: [],
    });

    sessionStorageVault.setDraft(convId!, "");
    const abortController = new AbortController();
    set({
      activeConversationId: convId!,
      composerQuote: null,
      composerAttachments: [],
      streamingAbort: abortController,
      streamingConversationId: convId!,
    });

    await activeSyncEngine.flushPushQueue().catch(() => undefined);

    // 2. Optional Single-Step Web Search (`POST /api/search`)
    let searchCitations: WebCitation[] = [];
    let searchContextBlock = "";
    const prefs = activeSyncEngine.getSnapshot().preferences;
    const searchMode = prefs?.webSearchMode ?? "auto";
    const useNativeSearch =
      state.webSearchEnabled &&
      model.supportsNativeWebSearch &&
      (searchMode === "native" || searchMode === "auto");

    if (state.webSearchEnabled && !useNativeSearch && plainText) {
      try {
        const searchRes = await currentAdapter.searchWeb({
          query: plainText.slice(0, 380),
          maxResults: 5,
          fetchTopPages: 2,
          language: "auto",
          timeRange: null,
          mode: searchMode === "external" ? "external" : searchMode === "searxng" ? "searxng" : "auto",
        });
        searchCitations = searchRes.citations;
        searchContextBlock = `\n\n${searchRes.contextMarkdown}`;
      } catch (err) {
        get().showToast(
          "info",
          err instanceof Error ? `联网检索降级跳过：${err.message}` : "联网检索暂不可用，已直接回答",
        );
      }
    }

    // 3. Build conversation history context (including extracted document text & quotes)
    const historyMsgs = (
      activeSyncEngine.getSnapshot().messagesByConversation[convId!] ?? []
    ).filter((m) => m.id !== assistantMsgId && m.deletedAt === null);

    const proxyMessages = historyMsgs.map((m) => {
      const docExcerpts = m.attachments
        .filter((a) => a.kind === "document" && a.extractedText)
        .map((a) => `[文档《${a.filename}》摘录]:\n${a.extractedText}`)
        .join("\n\n");
      const quotePrefix = m.quote ? `> 引用片段：「${m.quote.snippet}」\n\n` : "";
      const extraSearch = m.id === userMsgId ? searchContextBlock : "";
      const imageAttachmentIds = m.attachments
        .filter((a) => a.kind === "image" && a.status === "ready")
        .map((a) => a.id);

      return {
        role: m.role,
        content: `${quotePrefix}${m.contentMarkdown}${docExcerpts ? `\n\n${docExcerpts}` : ""}${extraSearch}`,
        attachmentIds: imageAttachmentIds,
      };
    });

    const localKey =
      !provider.isShared && provider.routeMode === "direct"
        ? localDirectKeyVault.getKey(user.id, provider.id)
        : null;

    let accText = "";
    let accReasoning = "";
    const accCitations: WebCitation[] = [...searchCitations];
    let finalStatus: "done" | "error" = "done";
    let finalError: string | null = null;

    const updateLocalAssistantPreview = () => {
      const latestSynced = (
        activeSyncEngine?.getSnapshot().messagesByConversation[convId!] ?? []
      ).find((m) => m.id === assistantMsgId);
      const updatedMsg: Message = {
        ...(latestSynced ?? assistantPlaceholder),
        contentMarkdown: accText,
        reasoning: accReasoning || null,
        citations: [...accCitations],
        status: "streaming",
        updatedAt: Date.now(),
      };
      set((prev) => {
        const list = [...(prev.sync.messagesByConversation[convId!] ?? [])];
        const idx = list.findIndex((m) => m.id === assistantMsgId);
        if (idx >= 0) list[idx] = updatedMsg;
        else list.push(updatedMsg);
        return {
          sync: {
            ...prev.sync,
            messagesByConversation: {
              ...prev.sync.messagesByConversation,
              [convId!]: list,
            },
          },
        };
      });
    };

    if (accCitations.length > 0) {
      updateLocalAssistantPreview();
    }

    try {
      const stream = currentAdapter.streamChat(
        provider,
        {
          providerId: provider.id,
          modelId: model.id,
          messages: proxyMessages,
          enableNativeWebSearch: useNativeSearch,
          ...(model.supportsReasoning
            ? { reasoning: { effort: state.reasoningEffort } }
            : {}),
          conversationId: convId!,
          assistantMessageId: assistantMsgId,
        },
        abortController.signal,
        localKey,
      );

      for await (const ev of stream) {
        if (ev.type === "delta") {
          accText += ev.text;
          updateLocalAssistantPreview();
        } else if (ev.type === "reasoning_delta") {
          accReasoning += ev.text;
          updateLocalAssistantPreview();
        } else if (ev.type === "citation") {
          if (!accCitations.some((c) => c.url === ev.citation.url)) {
            accCitations.push({
              ...ev.citation,
              index: accCitations.length + 1,
            });
            updateLocalAssistantPreview();
          }
        } else if (ev.type === "error") {
          finalStatus = "error";
          finalError = ev.message;
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        finalStatus = "error";
        finalError = err instanceof Error ? err.message : "流式生成异常";
      }
    } finally {
      set({ streamingAbort: null, streamingConversationId: null });
    }

    // 4. Sync final assistant state (`done` or `error`) to server!
    const currentSyncedMsg = (
      activeSyncEngine.getSnapshot().messagesByConversation[convId!] ?? []
    ).find((m) => m.id === assistantMsgId);
    const baseVer =
      currentSyncedMsg && currentSyncedMsg.version > 0
        ? currentSyncedMsg.version
        : null;
    const finishTime = activeSyncEngine.getCalibratedServerNow();

    const finalAssistantMsg: Message = {
      ...(currentSyncedMsg ?? assistantPlaceholder),
      contentMarkdown: accText || (finalError ? "" : "（已停止生成）"),
      reasoning: accReasoning || null,
      citations: accCitations,
      status: finalStatus,
      errorMessage: finalError,
      updatedAt: finishTime,
    };

    activeSyncEngine.stageMessage(finalAssistantMsg, {
      id: assistantMsgId,
      conversationId: convId!,
      baseVersion: baseVer,
      role: "assistant",
      contentMarkdown: finalAssistantMsg.contentMarkdown,
      reasoning: finalAssistantMsg.reasoning,
      citations: finalAssistantMsg.citations,
      modelId: model.id,
      status: finalStatus,
      errorMessage: finalError,
      attachmentIds: [],
      createdAt: assistantPlaceholder.createdAt,
      updatedAt: finishTime,
    });
    await activeSyncEngine.flushPushQueue().catch(() => undefined);
  },

  stopActiveStream() {
    get().streamingAbort?.abort();
    set({ streamingAbort: null, streamingConversationId: null });
  },

  async runSelectionStream({
    text,
    preset,
    sourcePlatform,
    sourceApp,
    existingConversationId,
    onChunk,
  }) {
    if (!activeSyncEngine) return null;
    const state = get();
    const { user, providers } = state;
    if (!user) return null;

    state.streamingAbort?.abort();

    const prefs = state.sync.preferences;
    const targetProvId =
      preset.providerId ??
      prefs?.defaultSelectionProviderId ??
      state.selectedProviderId;
    const provider =
      providers.find((p) => p.id === targetProvId) ?? providers[0];
    const targetModId =
      preset.modelId ??
      prefs?.defaultSelectionModelId ??
      state.selectedModelId;
    const model =
      provider?.models.find((m) => m.id === targetModId) ?? provider?.models[0];

    if (!provider || !model) {
      get().showToast("error", "暂无可用模型渠道执行划词动作");
      return null;
    }

    const now = activeSyncEngine.getCalibratedServerNow();
    const convId = existingConversationId ?? `sel-${crypto.randomUUID().slice(0, 12)}`;
    const existingConv = activeSyncEngine.getSnapshot().conversations[convId];

    if (!existingConv) {
      const title = `${preset.label}：${text.replace(/\s+/g, " ").slice(0, 42)}`;
      const selConv: Conversation = {
        id: convId,
        type: "selection",
        title,
        providerId: provider.id,
        modelId: model.id,
        pinned: false,
        expiresAt: now + 7 * 86_400_000,
        promotedAt: null,
        sourcePlatform,
        sourceApp,
        selectionPresetId: preset.id,
        version: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
        purgedAt: null,
      };
      activeSyncEngine.stageConversation(selConv, {
        id: convId,
        baseVersion: null,
        createType: "selection",
        title,
        providerId: provider.id,
        modelId: model.id,
        sourcePlatform,
        sourceApp,
        selectionPresetId: preset.id,
        updatedAt: now,
      });
    }

    const userMsgId = `msg-su-${crypto.randomUUID().slice(0, 10)}`;
    const asstMsgId = `msg-sa-${crypto.randomUUID().slice(0, 10)}`;

    activeSyncEngine.stageMessage(
      {
        id: userMsgId,
        conversationId: convId,
        role: "user",
        contentMarkdown: text,
        richDocJson: plainTextToRichDoc(text),
        quote: null,
        attachments: [],
        reasoning: null,
        citations: [],
        modelId: null,
        status: "done",
        errorMessage: null,
        version: 0,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: userMsgId,
        conversationId: convId,
        baseVersion: null,
        role: "user",
        contentMarkdown: text,
        attachmentIds: [],
        status: "done",
        createdAt: now,
        updatedAt: now,
      },
    );

    const abortController = new AbortController();
    set({ streamingAbort: abortController, streamingConversationId: convId });

    const localKey =
      !provider.isShared && provider.routeMode === "direct"
        ? localDirectKeyVault.getKey(user.id, provider.id)
        : null;

    let reply = "";
    try {
      const stream = currentAdapter.streamChat(
        provider,
        {
          providerId: provider.id,
          modelId: model.id,
          messages: [
            { role: "system", content: preset.systemPrompt, attachmentIds: [] },
            { role: "user", content: text, attachmentIds: [] },
          ],
          enableNativeWebSearch: false,
          conversationId: convId,
          assistantMessageId: asstMsgId,
        },
        abortController.signal,
        localKey,
      );

      for await (const ev of stream) {
        if (ev.type === "delta") {
          reply += ev.text;
          activeSyncEngine.stageMessage(
            {
              id: asstMsgId,
              conversationId: convId,
              role: "assistant",
              contentMarkdown: reply,
              richDocJson: null,
              quote: null,
              attachments: [],
              reasoning: null,
              citations: [],
              modelId: model.id,
              status: "streaming",
              errorMessage: null,
              version: 0,
              createdAt: now + 1,
              updatedAt: Date.now(),
              deletedAt: null,
            },
            {
              id: asstMsgId,
              conversationId: convId,
              baseVersion: null,
              role: "assistant",
              contentMarkdown: reply,
              modelId: model.id,
              attachmentIds: [],
              status: "done",
              createdAt: now + 1,
              updatedAt: Date.now(),
            },
          );
          onChunk?.();
        }
      }
    } finally {
      set({ streamingAbort: null, streamingConversationId: null });
    }

    if (abortController.signal.aborted && !reply) {
      return null;
    }

    await activeSyncEngine.flushPushQueue().catch(() => undefined);
    return { conversationId: convId, replyMarkdown: reply };
  },

  /**
   * CONTRACT §4.2 & §7: Strict promotion order!
   * 1. Call `POST /api/selections/:id/promote` and await 200 OK;
   * 2. Update local conversation state immediately to `type: 'chat'`, `expiresAt: null`;
   * 3. If triggered from floating selection window (`selection_panel` / `process_text_sheet`),
   *    invoke `promote_selection_to_main_window({ payload: { conversationId } })` AFTER 200 OK!
   */
  async promoteSelectionConversation(conversationId, opts) {
    try {
      const res = await currentAdapter.promoteSelection(conversationId);
      activeSyncEngine?.applyPromotedConversation(res.conversation);

      if (opts?.fromFloatingSelectionWindow) {
        await nativeBridge.promoteSelectionToMainWindow({
          conversationId: res.conversation.id,
          focusMessageId: null,
        });
      }

      applyWindowTransparencyClass("main");
      set({
        launchMode: "main",
        sidebarTab: "chat",
        activeConversationId: res.conversation.id,
      });
      get().showToast("success", "已升级为永久正式对话，可随时跨端继续深入探讨");
      return res.conversation;
    } catch (err) {
      get().showToast(
        "error",
        err instanceof Error ? err.message : "划词转正失败",
      );
      return null;
    }
  },

  async refreshProviders() {
    const res = await currentAdapter.listProviders();
    const prefs = get().sync.preferences;
    set((prev) => {
      const list = res.providers;
      let providerId = prev.selectedProviderId ?? prefs?.defaultChatProviderId ?? null;
      let provider = list.find((p) => p.id === providerId) ?? list[0] ?? null;
      providerId = provider?.id ?? null;

      let modelId = prev.selectedModelId ?? prefs?.defaultChatModelId ?? null;
      if (provider && !provider.models.some((m) => m.id === modelId)) {
        modelId = provider.models[0]?.id ?? null;
      }
      return {
        providers: list,
        selectedProviderId: providerId,
        selectedModelId: modelId,
      };
    });
  },

  async saveOwnProvider(req, localDirectApiKey) {
    const user = get().user;
    if (!user) return;

    // CONTRACT §1.2 & §3.1: Strip `apiKey` completely when `routeMode === 'direct'`!
    const sanitizedReq: UpsertProviderRequest =
      req.routeMode === "direct"
        ? {
            id: req.id,
            name: req.name,
            kind: req.kind,
            routeMode: "direct",
            baseUrl: req.baseUrl,
            models: req.models,
            sharedWithMembers: false,
            sharedModelIds: [],
          }
        : req;

    const saved = await currentAdapter.upsertProvider(sanitizedReq);
    if (saved.routeMode === "direct" && localDirectApiKey !== undefined) {
      localDirectKeyVault.setKey(user.id, saved.id, localDirectApiKey);
    }
    await get().refreshProviders();
  },

  async removeOwnProvider(providerId) {
    const user = get().user;
    await currentAdapter.deleteProvider(providerId);
    if (user) {
      localDirectKeyVault.removeKey(user.id, providerId);
    }
    await get().refreshProviders();
  },

  async updatePreferences(patch) {
    if (!activeSyncEngine) return;
    const now = activeSyncEngine.getCalibratedServerNow();
    const cur = activeSyncEngine.getSnapshot().preferences ?? {
      theme: "system",
      defaultChatProviderId: null,
      defaultChatModelId: null,
      defaultSelectionProviderId: null,
      defaultSelectionModelId: null,
      webSearchMode: "auto",
      macSelectionToolbarEnabled: true,
      macSelectionAppBlacklist: [],
      selectionPresets: structuredClone(DEFAULT_SELECTION_PRESETS),
      version: 0,
      updatedAt: now,
    };

    const nextPrefs: UserPreferences = {
      ...cur,
      ...patch,
      updatedAt: now,
    };

    if (patch.theme) {
      applyDocumentTheme(patch.theme);
    }

    activeSyncEngine.stagePreferences(nextPrefs, {
      baseVersion: cur.version > 0 ? cur.version : null,
      ...patch,
      updatedAt: now,
    });
    await activeSyncEngine.flushPushQueue();
  },
}));

export function applyDocumentTheme(theme: "system" | "light" | "dark"): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const prefersDark =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const useDark = theme === "dark" || (theme === "system" && prefersDark);
  root.classList.toggle("dark", useDark);
}

function applyWindowTransparencyClass(mode: LaunchContext["mode"]): void {
  if (typeof document === "undefined") return;
  document.body.classList.toggle("transparent-window", mode !== "main");
}

export function getActiveBackendAdapter(): OmniSparkBackendAdapter {
  return currentAdapter;
}
