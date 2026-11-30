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
  captureSecureCredentialWrites,
  flushSecureCredentialWrites,
  generatePkcePair,
  isAuthorizedWebDirectOrigin,
  legAOAuthVault,
  localDirectKeyVault,
  resolveProviderUpstreamOrigin,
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
import { startNativeSessionRenewal } from "../services/native-session-renewal.js";
import { selectionSessionErrorMessage } from "../services/session-errors.js";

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
  activeAndroidProcessTextId: string | null;
  autoStartedAndroidProcessTextId: string | null;

  providers: ProviderView[];
  providersReady: boolean;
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
    isCurrent?: () => boolean;
    preparedSession?: { userId: string; deviceId: string };
  }): Promise<{ conversationId: string; replyMarkdown: string } | null>;
  refreshSelectionSession(): Promise<void>;
  claimAndroidProcessTextAutoRun(intentId: string): boolean;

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
let sessionGeneration = 0;
let oauthAttempt = 0;
let stopNativeRenewal: (() => void) | null = null;
let selectionSessionUnlisten: (() => void) | null = null;
let selectionSessionRefresh: Promise<void> | null = null;
let selectionDataRefresh: { generation: number; startedAt: number; promise: Promise<void> | null } | null = null;
let providerRefreshSequence = 0;
const SELECTION_DATA_REFRESH_MS = 30_000;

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

export const useAppStore = create<AppStoreState>((set, get) => {
  const isSessionCurrent = (expectedGen: number, expectedUserId: string): boolean =>
    expectedGen === sessionGeneration && get().user?.id === expectedUserId;

  const refreshSelectionDataInBackground = () => {
    const generation = sessionGeneration;
    const userId = get().user?.id;
    const engine = activeSyncEngine;
    if (!userId || !engine || engine.isDisposed() || !get().providersReady) return;
    if (selectionDataRefresh?.generation === generation &&
      (selectionDataRefresh.promise || Date.now() - selectionDataRefresh.startedAt < SELECTION_DATA_REFRESH_MS)) return;
    const refresh = { generation, startedAt: Date.now(), promise: null as Promise<void> | null };
    selectionDataRefresh = refresh;
    // Toolbar/preset interaction never waits on these independent requests.
    refresh.promise = Promise.allSettled([get().refreshProviders(), engine.pullDelta()]).then((results) => {
      if (!isSessionCurrent(generation, userId) || engine.isDisposed()) return;
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") get().showToast("error", selectionSessionErrorMessage(failed.reason));
    }).finally(() => { refresh.promise = null; });
  };

  // Forget a view without revoking main's device or erasing user keys/offline work.
  const clearSessionView = () => {
    sessionGeneration += 1;
    currentAdapter.advanceSessionGeneration();
    stopNativeRenewal?.();
    stopNativeRenewal = null;
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine?.dispose();
    activeSyncEngine = null;
    set({
      user: null, deviceId: null, providers: [], providersReady: false, selectedProviderId: null,
      activeAndroidProcessText: null, activeAndroidProcessTextId: null, autoStartedAndroidProcessTextId: null,
      selectedModelId: null, activeConversationId: null, composerQuote: null,
      composerAttachments: [], streamingAbort: null, streamingConversationId: null,
      wsStatus: "disconnected", sync: createInitialSyncSnapshot(),
      authLoading: false, booted: true,
    });
  };

  return {
  booted: false,
  authLoading: true,
  user: null,
  deviceId: null,
  wsStatus: "disconnected",

  capabilities: DEFAULT_CAPABILITIES,
  launchMode: "main",
  macPermissions: { accessibility: "granted" },
  activeAndroidProcessText: null,
  activeAndroidProcessTextId: null,
  autoStartedAndroidProcessTextId: null,

  providers: [],
  providersReady: false,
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

    const bootGen = ++sessionGeneration;
    set({ providersReady: false, activeAndroidProcessText: null, activeAndroidProcessTextId: null, autoStartedAndroidProcessTextId: null });
    stopNativeRenewal?.();
    stopNativeRenewal = null;
    selectionSessionRefresh = null;
    selectionSessionUnlisten?.();
    selectionSessionUnlisten = null;
    intentUnlisten?.();
    macPermUnlisten?.();
    currentAdapter.advanceSessionGeneration();
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine?.dispose();
    activeSyncEngine = null;

    const [capabilities, launchCtx] = await Promise.all([
      nativeBridge.getPlatformCapabilities(),
      nativeBridge.getLaunchContext(),
    ]);
    if (sessionGeneration !== bootGen) return;

    let macPermissions: MacPermissions = { accessibility: "granted" };
    if (capabilities.supportsAccessibilityPermission) {
      try {
        macPermissions = await nativeBridge.getMacPermissions();
      } catch {
        macPermissions = { accessibility: "denied" };
      }
    }
    if (sessionGeneration !== bootGen) return;

    applyWindowTransparencyClass(launchCtx.mode);

    set({
      capabilities,
      launchMode: launchCtx.mode,
      macPermissions,
    });

    // Restore PKCE and Bearer tokens before consuming callbacks or requesting /me.
    try {
      await nativeBridge.initializeSecureCredentialStorage();
    } catch {
      if (sessionGeneration !== bootGen) return;
      set({
        user: null, deviceId: null, providers: [], providersReady: false, selectedProviderId: null,
        selectedModelId: null, activeConversationId: null, composerQuote: null,
        composerAttachments: [], streamingAbort: null, streamingConversationId: null,
        wsStatus: "disconnected", sync: createInitialSyncSnapshot(),
        authLoading: false, booted: true,
      });
      get().showToast("error", "无法读取系统安全存储，请在主窗口重试");
      return;
    }
    if (sessionGeneration !== bootGen) return;

    if (nativeBridge.isReadOnlyCredentialWindow() && !currentAdapter.isMock) {
      selectionSessionUnlisten = nativeBridge.onMacSelectionToolbarShow(() => {
        void get().refreshSelectionSession().then(refreshSelectionDataInBackground).catch((error: unknown) => {
          get().showToast("error", selectionSessionErrorMessage(error));
        });
      });
    }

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
            activeAndroidProcessTextId: intent.id,
          });
        } else if (intent.kind === "open_conversation") {
          applyWindowTransparencyClass("main");
          set({
            launchMode: "main",
            activeAndroidProcessText: null,
            activeAndroidProcessTextId: null,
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
          const callbackState = intent.payload.state;
          const consumed = captureSecureCredentialWrites(() => legAOAuthVault.consumeMatching(callbackState));
          const matchedLegA = consumed.value;
          if (!matchedLegA) {
            // CONTRACT §2.2: MUST reject callback when local initiated state does not match!
            get().showToast("error", "OAuth 回调安全校验未通过（State 不匹配或已超时）");
            continue;
          }
          const oauthGen = sessionGeneration;
          try {
            await consumed.completion;
            if (sessionGeneration !== oauthGen) continue;
            const res = await currentAdapter.exchangeAppOAuth({
              code: intent.payload.code,
              codeVerifier: matchedLegA.codeVerifier,
              deviceName: `${matchedLegA.platform.toUpperCase()} App`,
              platform: matchedLegA.platform,
            });
            if (sessionGeneration !== oauthGen) continue;
            await get().completeAuthenticatedSession(res.user, res.deviceId);
          } catch (err) {
            if (sessionGeneration === oauthGen) {
              get().showToast(
                "error",
                err instanceof Error ? err.message : "OAuth 令牌兑换失败",
              );
            }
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
      const me = nativeBridge.isReadOnlyCredentialWindow() && !sessionStorageVault.getNativeTokens()
        ? null : await currentAdapter.getMe();
      if (sessionGeneration !== bootGen) return;
      if (me) {
        await get().completeAuthenticatedSession(me.user, me.deviceId);
      } else {
        set({
          user: null,
          deviceId: null,
          wsStatus: "disconnected",
          providers: [],
          providersReady: false,
          selectedProviderId: null,
          selectedModelId: null,
          activeConversationId: null,
          composerQuote: null,
          composerAttachments: [],
          streamingAbort: null,
          streamingConversationId: null,
          sync: createInitialSyncSnapshot(),
          authLoading: false,
          booted: true,
        });
      }
    } catch (error) {
      if (sessionGeneration !== bootGen) return;
      set({
        user: null,
        deviceId: null,
        wsStatus: "disconnected",
        providers: [],
        providersReady: false,
        selectedProviderId: null,
        selectedModelId: null,
        activeConversationId: null,
        sync: createInitialSyncSnapshot(),
        authLoading: false,
        booted: true,
      });
      if (nativeBridge.isReadOnlyCredentialWindow()) {
        get().showToast("error", selectionSessionErrorMessage(error));
      }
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
    const switchedOwner = get().user !== null && (get().user?.id !== user.id || get().deviceId !== deviceId);
    // Advance session generation and immediately dispose previous stream/WS/SyncEngine + adapter fetches (GPT Blocker #1 & rev 6)
    const myGen = ++sessionGeneration;
    stopNativeRenewal?.();
    stopNativeRenewal = null;
    currentAdapter.advanceSessionGeneration();
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine?.dispose();
    activeSyncEngine = null;

    // Strictly hydrate ONLY this authenticated userId's isolated snapshot (never cross-account cache)
    const cachedSnapshot = sessionStorageVault.getSyncSnapshot<SyncStateSnapshot>(user.id);
    const engine = new SyncEngine(
      currentAdapter,
      (snap) => {
        if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) return;
        if (!nativeBridge.isReadOnlyCredentialWindow()) sessionStorageVault.setSyncSnapshot(user.id, snap);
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

    const initialSnap = engine.getSnapshot();
    const initialFirstChat = Object.values(initialSnap.conversations)
      .filter((c) => c.type === "chat" && c.deletedAt === null)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)[0];
    if (initialSnap.preferences?.theme) {
      applyDocumentTheme(initialSnap.preferences.theme);
    }

    // Atomically reset all UI state to this user's isolated snapshot (zero carryover from prior account)
    set({
      user,
      deviceId,
      wsStatus: "disconnected",
      authLoading: false,
      booted: true,
      providers: [],
      providersReady: false,
      ...(switchedOwner ? { activeAndroidProcessText: null, activeAndroidProcessTextId: null, autoStartedAndroidProcessTextId: null } : {}),
      selectedProviderId: null,
      selectedModelId: null,
      activeConversationId: initialFirstChat?.id ?? null,
      composerQuote: null,
      composerAttachments: [],
      streamingAbort: null,
      streamingConversationId: null,
      sync: initialSnap,
    });

    await get().refreshProviders();
    if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) return;

    if (nativeBridge.isReadOnlyCredentialWindow()) {
      // A secondary view has its own in-memory engine and uses HTTP only.
      await engine.pullDelta();
      if (isSessionCurrent(myGen, user.id) && !engine.isDisposed()) {
        selectionDataRefresh = { generation: myGen, startedAt: Date.now(), promise: null };
      }
      return;
    }
    if (nativeBridge.isNativeTauri() && !currentAdapter.isMock) {
      stopNativeRenewal = startNativeSessionRenewal(currentAdapter, {
        isCurrent: () => isSessionCurrent(myGen, user.id),
        onExpired: () => {
          if (!isSessionCurrent(myGen, user.id)) return;
          clearSessionView();
          get().showToast("error", "登录会话已失效，请重新登录");
        },
      });
    }

    const wsHandle = currentAdapter.connectRealtime({
      onStatusChange: (status) => {
        if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) return;
        set({ wsStatus: status });
        if (status === "revoked") {
          void get().logoutAndPurge();
          get().showToast("error", "当前设备会话已被吊销或账号已停用，已安全清理本地缓存");
        }
      },
      onFrame: (frame) => {
        if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) return;
        if (frame.type === "auth:ok") {
          void engine.handleAuthOk(frame);
        } else if (frame.type === "sync:delta") {
          void engine.handleWsDelta(frame).then(() => {
            if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) return;
            wsHandle.sendAck(engine.getSnapshot().localCursor);
          });
        } else if (frame.type === "sync:hint") {
          void engine.handleWsHint();
        } else if (frame.type === "providers:changed") {
          void get().refreshProviders();
        }
      },
    });

    if (!isSessionCurrent(myGen, user.id) || engine.isDisposed()) {
      wsHandle.disconnect();
      return;
    }
    activeWsHandle = wsHandle;
  },

  async startOAuthLogin(provider, inviteCode) {
    const { capabilities } = get();
    const cleanInvite = inviteCode?.trim() || undefined;

    if (currentAdapter.isMock) {
      const loginGen = sessionGeneration;
      try {
        currentAdapter.buildOAuthStartUrl(provider, {
          platform: capabilities.platform,
          redirect: "web",
          codeChallengeMethod: "S256",
          ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
        });
        const me = await currentAdapter.getMe();
        if (sessionGeneration !== loginGen) return;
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

    const loginGen = sessionGeneration;
    const attempt = ++oauthAttempt;
    const isCurrent = () => sessionGeneration === loginGen && oauthAttempt === attempt;
    const native = nativeBridge.isNativeTauri();
    let saved = false;
    try {
      if (native && !nativeBridge.isMainWindow()) throw new Error("请在主窗口发起原生登录");
      await nativeBridge.initializeSecureCredentialStorage();
      const { codeVerifier, codeChallenge, state } = await generatePkcePair();
      if (!isCurrent()) return;
      let appCallbackMode: "app_link" | "loopback" | "custom_scheme" =
        capabilities.platform === "android" ? "app_link" : "custom_scheme";
      let loopbackPort: number | undefined;
      if (native && capabilities.platform === "macos") {
        try {
          const loopback = await nativeBridge.startOAuthLoopback();
          loopbackPort = loopback.port;
          appCallbackMode = "loopback";
        } catch {
          appCallbackMode = "custom_scheme";
        }
      }
      if (!isCurrent()) return;
      saved = true;
      // The system browser may return after this WebView is destroyed.
      await flushSecureCredentialWrites(() => legAOAuthVault.save({ provider, state, codeVerifier, platform: capabilities.platform, appCallbackMode }));
      if (!isCurrent()) return;
      const url = currentAdapter.buildOAuthStartUrl(provider, {
        platform: capabilities.platform, redirect: "app", codeChallenge,
        codeChallengeMethod: "S256", state, appCallbackMode,
        ...(loopbackPort !== undefined ? { loopbackPort } : {}),
        ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
      });
      if (native) await nativeBridge.openOAuthUrl(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      if (!isCurrent()) return;
      if (saved) {
        try { await flushSecureCredentialWrites(() => legAOAuthVault.clear()); } catch { /* Report one safe error below. */ }
      }
      if (isCurrent()) get().showToast("error", nativeBridge.isReadOnlyCredentialWindow()
        ? "请在主窗口发起原生登录" : "无法启动 OAuth 登录，请重试");
    }
  },

  async loginWithAccessKey(accessKey, deviceName) {
    const { capabilities } = get();
    const loginGen = ++sessionGeneration;
    const res = await currentAdapter.loginWithAccessKey({
      accessKey: accessKey.trim(),
      deviceName: deviceName.trim() || `${capabilities.platform.toUpperCase()} Client`,
      platform: capabilities.platform,
    });
    if (sessionGeneration !== loginGen) return;
    await get().completeAuthenticatedSession(res.user, res.deviceId);
  },

  async logoutAndPurge() {
    const logoutGen = ++sessionGeneration;
    stopNativeRenewal?.();
    stopNativeRenewal = null;
    selectionSessionRefresh = null;
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine?.dispose();
    activeSyncEngine = null;

    // Immediately clear UI state before async network logout so stale responses cannot re-populate UI
    set({
      user: null,
      deviceId: null,
      wsStatus: "disconnected",
      providers: [],
      providersReady: false,
      activeAndroidProcessText: null,
      activeAndroidProcessTextId: null,
      autoStartedAndroidProcessTextId: null,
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

    let serverLogoutFailed = false;
    try {
      await currentAdapter.logout();
    } catch {
      // Ensure local wipe always succeeds even offline, but surface unconfirmed server logout
      serverLogoutFailed = true;
    }
    if (sessionGeneration === logoutGen) {
      try {
        await flushSecureCredentialWrites(() => sessionStorageVault.purgeAllSessionData());
      } catch {
        serverLogoutFailed = true;
      }
      if (serverLogoutFailed && sessionGeneration === logoutGen) {
        get().showToast(
          "error",
          "已清空本机会话缓存，但未能确认服务端退出；请检查网络或在其他设备中手动吊销该会话",
        );
      }
    }
  },

  async switchMockAccountRole(role) {
    if (!currentAdapter.isMock) return;
    sessionGeneration += 1;
    stopNativeRenewal?.();
    stopNativeRenewal = null;
    currentAdapter.advanceSessionGeneration();
    get().streamingAbort?.abort();
    activeWsHandle?.disconnect();
    activeWsHandle = null;
    activeSyncEngine?.dispose();
    activeSyncEngine = null;
    sessionStorageVault.purgeAllSessionData();

    set({
      user: null,
      deviceId: null,
      wsStatus: "disconnected",
      providers: [],
      providersReady: false,
      activeAndroidProcessText: null,
      activeAndroidProcessTextId: null,
      autoStartedAndroidProcessTextId: null,
      selectedProviderId: null,
      selectedModelId: null,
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
    const myEngine = activeSyncEngine;
    if (!myEngine || myEngine.isDisposed()) return;
    const trimmed = title.trim().slice(0, 200);
    if (!trimmed) return;
    const existing = myEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = myEngine.getCalibratedServerNow();
    const updated: Conversation = { ...existing, title: trimmed, updatedAt: now };
    myEngine.stageConversation(updated, {
      id: existing.id,
      baseVersion: existing.version,
      title: trimmed,
      updatedAt: now,
    });
    await myEngine.flushPushQueue();
  },

  async togglePinConversation(conversationId) {
    const myEngine = activeSyncEngine;
    if (!myEngine || myEngine.isDisposed()) return;
    const existing = myEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = myEngine.getCalibratedServerNow();
    const nextPinned = !existing.pinned;
    myEngine.stageConversation(
      { ...existing, pinned: nextPinned, updatedAt: now },
      {
        id: existing.id,
        baseVersion: existing.version,
        pinned: nextPinned,
        updatedAt: now,
      },
    );
    await myEngine.flushPushQueue();
  },

  async deleteConversation(conversationId) {
    const myEngine = activeSyncEngine;
    if (!myEngine || myEngine.isDisposed()) return;
    const existing = myEngine.getSnapshot().conversations[conversationId];
    if (!existing) return;
    const now = myEngine.getCalibratedServerNow();
    myEngine.stageConversation(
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
    await myEngine.flushPushQueue();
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
    const myGen = sessionGeneration;
    const myUserId = get().user?.id;
    if (!myUserId) return;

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
      if (!isSessionCurrent(myGen, myUserId)) return;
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
        if (!isSessionCurrent(myGen, myUserId)) return;
        uploadBlob = compressed.blob;
        finalMime = compressed.mimeType;
        width = compressed.width;
        height = compressed.height;
      }

      updateChip({ stage: "presigning", sizeBytes: uploadBlob.size });
      const sha256 = await computeSha256Hex(uploadBlob);
      if (!isSessionCurrent(myGen, myUserId)) return;

      const presigned = await currentAdapter.presignAttachment({
        kind,
        filename,
        mimeType: finalMime,
        sizeBytes: uploadBlob.size,
        sha256,
      });
      if (!isSessionCurrent(myGen, myUserId)) return;

      updateChip({ stage: "uploading" });
      await currentAdapter.uploadStagingBytes(
        presigned.uploadUrl,
        uploadBlob,
        presigned.requiredHeaders,
      );
      if (!isSessionCurrent(myGen, myUserId)) return;

      updateChip({ stage: "verifying" });
      const completed = await currentAdapter.completeAttachment(
        presigned.attachmentId,
        {
          sha256,
          ...(width ? { width } : {}),
          ...(height ? { height } : {}),
        },
      );
      if (!isSessionCurrent(myGen, myUserId)) return;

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
    const myEngine = activeSyncEngine;
    if (!myEngine || myEngine.isDisposed()) return;
    const state = get();
    const { user, providers } = state;
    if (!user) return;
    const myGen = sessionGeneration;
    const myUserId = user.id;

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
    const now = myEngine.getCalibratedServerNow();

    let convId = overrideConversationId ?? state.activeConversationId;
    let existingConv = convId ? myEngine.getSnapshot().conversations[convId] : undefined;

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
      myEngine.stageConversation(newConv, {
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

    myEngine.stageMessage(userMessage, {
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
    myEngine.stageMessage(assistantPlaceholder, {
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

    sessionStorageVault.setDraft(myUserId, convId!, "");
    const abortController = new AbortController();
    set({
      activeConversationId: convId!,
      composerQuote: null,
      composerAttachments: [],
      streamingAbort: abortController,
      streamingConversationId: convId!,
    });

    await myEngine.flushPushQueue().catch(() => undefined);
    if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) return;

    // 2. Optional Single-Step Web Search (`POST /api/search`)
    let searchCitations: WebCitation[] = [];
    let searchContextBlock = "";
    const prefs = myEngine.getSnapshot().preferences;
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
        if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) return;
        searchCitations = searchRes.citations;
        searchContextBlock = `\n\n${searchRes.contextMarkdown}`;
      } catch (err) {
        if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) return;
        get().showToast(
          "info",
          err instanceof Error ? `联网检索降级跳过：${err.message}` : "联网检索暂不可用，已直接回答",
        );
      }
    }

    // 3. Build conversation history context (including extracted document text & quotes)
    const historyMsgs = (
      myEngine.getSnapshot().messagesByConversation[convId!] ?? []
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

    const expectedOrigin =
      !provider.isShared && provider.routeMode === "direct"
        ? resolveProviderUpstreamOrigin(provider.kind, provider.baseUrl)
        : null;
    const localCredential =
      !provider.isShared && provider.routeMode === "direct"
        ? localDirectKeyVault.getCredentialForOrigin(
            myUserId,
            provider.id,
            expectedOrigin,
          )
        : null;

    let accText = "";
    let accReasoning = "";
    const accCitations: WebCitation[] = [...searchCitations];
    let finalStatus: "done" | "error" = "done";
    let finalError: string | null = null;

    const updateLocalAssistantPreview = () => {
      if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) return;
      const latestSynced = (
        myEngine.getSnapshot().messagesByConversation[convId!] ?? []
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
        localCredential,
      );

      for await (const ev of stream) {
        if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) {
          abortController.abort();
          return;
        }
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
      if (isSessionCurrent(myGen, myUserId) && get().streamingAbort === abortController) {
        set({ streamingAbort: null, streamingConversationId: null });
      }
    }

    if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) return;

    // 4. Sync final assistant state (`done` or `error`) to server!
    const currentSyncedMsg = (
      myEngine.getSnapshot().messagesByConversation[convId!] ?? []
    ).find((m) => m.id === assistantMsgId);
    const baseVer =
      currentSyncedMsg && currentSyncedMsg.version > 0
        ? currentSyncedMsg.version
        : null;
    const finishTime = myEngine.getCalibratedServerNow();

    const finalAssistantMsg: Message = {
      ...(currentSyncedMsg ?? assistantPlaceholder),
      contentMarkdown: accText || (finalError ? "" : "（已停止生成）"),
      reasoning: accReasoning || null,
      citations: accCitations,
      status: finalStatus,
      errorMessage: finalError,
      updatedAt: finishTime,
    };

    myEngine.stageMessage(finalAssistantMsg, {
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
    await myEngine.flushPushQueue().catch(() => undefined);
  },

  stopActiveStream() {
    get().streamingAbort?.abort();
    set({ streamingAbort: null, streamingConversationId: null });
  },

  async refreshSelectionSession() {
    if (!nativeBridge.isReadOnlyCredentialWindow() || currentAdapter.isMock) return;
    if (selectionSessionRefresh) return selectionSessionRefresh;
    const adapter = currentAdapter;
    let loadGen = sessionGeneration;
    const refresh = (async () => {
      await nativeBridge.reloadSecureCredentials(undefined, (next) => {
        if (sessionGeneration !== loadGen || currentAdapter !== adapter) return false;
        if ((get().user?.id ?? null) !== (next?.user.id ?? null) || get().deviceId !== (next?.deviceId ?? null)) {
          // Invalidate old-owner requests before the shared vault cache changes.
          // A token rotation for the same owner must leave pending HTTP pushes alive.
          clearSessionView();
          loadGen = sessionGeneration;
        }
        return true;
      });
      if (sessionGeneration !== loadGen || currentAdapter !== adapter) return;
      const tokens = sessionStorageVault.getNativeTokens();
      if (!tokens) {
        return;
      }
      const sameSession = get().user?.id === tokens.user.id && get().deviceId === tokens.deviceId &&
        activeSyncEngine && !activeSyncEngine.isDisposed();
      if (sameSession && get().providersReady) return;
      const requestGen = sessionGeneration;
      const me = await adapter.getMe();
      if (sessionGeneration !== requestGen || currentAdapter !== adapter) return;
      if (!me) {
        clearSessionView();
        return;
      }
      await get().completeAuthenticatedSession(me.user, me.deviceId);
    })();
    selectionSessionRefresh = refresh;
    try {
      await refresh;
    } finally {
      if (selectionSessionRefresh === refresh) selectionSessionRefresh = null;
    }
  },

  claimAndroidProcessTextAutoRun(intentId) {
    const state = get();
    if (!state.user || !state.providersReady || state.activeAndroidProcessTextId !== intentId || state.autoStartedAndroidProcessTextId === intentId) return false;
    set({ autoStartedAndroidProcessTextId: intentId });
    return true;
  },

  async runSelectionStream({
    text,
    preset,
    sourcePlatform,
    sourceApp,
    existingConversationId,
    onChunk,
    isCurrent,
    preparedSession,
  }) {
    const beforeUser = get().user?.id;
    const beforeDevice = get().deviceId;
    try {
      // MacSelectionPanel already reconciles before resolving its fresh preset.
      // Direct store callers still reconcile, and a superseded owner cannot skip it.
      if (!preparedSession || preparedSession.userId !== beforeUser || preparedSession.deviceId !== beforeDevice || !get().providersReady) {
        await get().refreshSelectionSession();
      }
    } catch (error) {
      get().showToast("error", selectionSessionErrorMessage(error));
      return null;
    }
    if (isCurrent && !isCurrent()) return null;
    if (get().user?.id !== beforeUser || get().deviceId !== beforeDevice) existingConversationId = null;
    const myEngine = activeSyncEngine;
    let state = get();
    const { user } = state;
    if (!user || !myEngine || myEngine.isDisposed()) {
      get().showToast("error", "请先在主窗口登录后使用划词");
      return null;
    }
    if (nativeBridge.isReadOnlyCredentialWindow()) {
      const currentPreset = (state.sync.preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS)
        .find((item) => item.id === preset.id);
      if (!currentPreset) {
        get().showToast("info", "划词预设已变更，请重新选择");
        return null;
      }
      // A delayed click must not send the previous account's custom prompt.
      preset = currentPreset;
    }
    const myGen = sessionGeneration;
    const myUserId = user.id;

    const requestedProviderId = preset.providerId ?? state.sync.preferences?.defaultSelectionProviderId ?? state.selectedProviderId;
    if (nativeBridge.isReadOnlyCredentialWindow() &&
      (state.providers.length === 0 || (requestedProviderId && !state.providers.some((item) => item.id === requestedProviderId)))) {
      try {
        await get().refreshProviders();
      } catch (error) {
        if (isSessionCurrent(myGen, myUserId) && (!isCurrent || isCurrent())) get().showToast("error", selectionSessionErrorMessage(error));
        return null;
      }
      if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed() || (isCurrent && !isCurrent())) return null;
      state = get();
      const latestPreset = (state.sync.preferences?.selectionPresets ?? DEFAULT_SELECTION_PRESETS).find((item) => item.id === preset.id);
      if (!latestPreset) {
        get().showToast("info", "划词预设已变更，请重新选择");
        return null;
      }
      preset = latestPreset;
    }
    const providers = state.providers;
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

    const now = myEngine.getCalibratedServerNow();
    const convId = existingConversationId ?? `sel-${crypto.randomUUID().slice(0, 12)}`;
    const existingConv = myEngine.getSnapshot().conversations[convId];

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
      myEngine.stageConversation(selConv, {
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

    myEngine.stageMessage(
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

    const expectedOrigin =
      !provider.isShared && provider.routeMode === "direct"
        ? resolveProviderUpstreamOrigin(provider.kind, provider.baseUrl)
        : null;
    const localCredential =
      !provider.isShared && provider.routeMode === "direct"
        ? localDirectKeyVault.getCredentialForOrigin(
            myUserId,
            provider.id,
            expectedOrigin,
          )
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
        localCredential,
      );

      for await (const ev of stream) {
        if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) {
          abortController.abort();
          return null;
        }
        if (ev.type === "delta") {
          reply += ev.text;
          myEngine.stageMessage(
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
      if (isSessionCurrent(myGen, myUserId) && get().streamingAbort === abortController) {
        set({ streamingAbort: null, streamingConversationId: null });
      }
    }

    if (!isSessionCurrent(myGen, myUserId) || myEngine.isDisposed()) {
      return null;
    }

    if (abortController.signal.aborted && !reply) {
      return null;
    }

    await myEngine.flushPushQueue().catch(() => undefined);
    return { conversationId: convId, replyMarkdown: reply };
  },

  /**
   * CONTRACT §4.2 & §7 + GPT Blockers #1 & #5: Strict promotion order & session verification!
   * 1. Capture session generation & userId; call `POST /api/selections/:id/promote` and await 200 OK;
   * 2. Re-verify the session generation & authenticated user are unchanged (abort with ZERO IPC if switched/logged out);
   * 3. Verify response explicitly confirms the target conversation is promoted (`id === conversationId`, `type === 'chat'`, `expiresAt === null`, not deleted/purged);
   * 4. Update local conversation state and ONLY THEN invoke `promote_selection_to_main_window`.
   */
  async promoteSelectionConversation(conversationId, opts) {
    const myGen = sessionGeneration;
    const myUserId = get().user?.id;
    const myEngine = activeSyncEngine;
    if (!myUserId) return null;

    try {
      const res = await currentAdapter.promoteSelection(conversationId);
      if (!isSessionCurrent(myGen, myUserId)) {
        return null;
      }

      const conv = res.conversation;
      if (
        conv.id !== conversationId ||
        conv.type !== "chat" ||
        conv.expiresAt !== null ||
        conv.deletedAt !== null ||
        conv.purgedAt !== null
      ) {
        throw new Error("服务端未确认该划词会话已转为正式对话");
      }

      if (myEngine && !myEngine.isDisposed()) {
        myEngine.applyPromotedConversation(conv);
      }

      if (opts?.fromFloatingSelectionWindow) {
        await nativeBridge.promoteSelectionToMainWindow({
          conversationId: conv.id,
          focusMessageId: null,
        });
        if (!isSessionCurrent(myGen, myUserId)) {
          return null;
        }
      }

      applyWindowTransparencyClass("main");
      set({
        launchMode: "main",
        sidebarTab: "chat",
        activeConversationId: conv.id,
      });
      get().showToast("success", "已升级为永久正式对话，可随时跨端继续深入探讨");
      return conv;
    } catch (err) {
      if (isSessionCurrent(myGen, myUserId)) {
        get().showToast(
          "error",
          err instanceof Error ? err.message : "划词转正失败",
        );
      }
      return null;
    }
  },

  async refreshProviders() {
    const myGen = sessionGeneration;
    const myUserId = get().user?.id;
    if (!myUserId) return;
    const requestSequence = ++providerRefreshSequence;

    const res = await currentAdapter.listProviders();
    if (!isSessionCurrent(myGen, myUserId) || requestSequence !== providerRefreshSequence) return;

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
        providersReady: true,
        selectedProviderId: providerId,
        selectedModelId: modelId,
      };
    });
  },

  async saveOwnProvider(req, localDirectApiKey) {
    const myGen = sessionGeneration;
    const myUserId = get().user?.id;
    if (!myUserId) return;

    if (req.routeMode === "direct" && !nativeBridge.isNativeTauri()) {
      const candidateOrigin = resolveProviderUpstreamOrigin(req.kind, req.baseUrl);
      if (!isAuthorizedWebDirectOrigin(candidateOrigin)) {
        throw new Error(
          "当前 Web 构建受 CSP 限制，直连模式仅支持官方上游域名（OpenAI / Gemini / Anthropic / OpenRouter）；自定义地址请使用 vps_proxy 模式",
        );
      }
    }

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
    if (!isSessionCurrent(myGen, myUserId)) return;

    await flushSecureCredentialWrites(() => {
      if (saved.routeMode === "direct") {
        const confirmedOrigin = resolveProviderUpstreamOrigin(
          saved.kind,
          saved.baseUrl,
        );
        if (localDirectApiKey !== undefined) {
          if (localDirectApiKey.trim().length > 0 && confirmedOrigin) {
            localDirectKeyVault.setKey(
              myUserId,
              saved.id,
              localDirectApiKey,
              confirmedOrigin,
            );
          } else {
            localDirectKeyVault.removeKey(myUserId, saved.id);
          }
        } else {
          const invalidated = localDirectKeyVault.invalidateIfOriginChanged(
            myUserId,
            saved.id,
            confirmedOrigin,
          );
          if (invalidated) {
            get().showToast(
              "info",
              "直连上游地址已变更，原绑定的本机 API Key 已自动作废，请重新录入确认",
            );
          }
        }
      } else {
        localDirectKeyVault.removeKey(myUserId, saved.id);
      }
    });
    if (!isSessionCurrent(myGen, myUserId)) return;
    await get().refreshProviders();
  },

  async removeOwnProvider(providerId) {
    const myGen = sessionGeneration;
    const myUserId = get().user?.id;
    await currentAdapter.deleteProvider(providerId);
    if (!myUserId || !isSessionCurrent(myGen, myUserId)) return;
    await flushSecureCredentialWrites(() => localDirectKeyVault.removeKey(myUserId, providerId));
    if (isSessionCurrent(myGen, myUserId)) {
      await get().refreshProviders();
    }
  },

  async updatePreferences(patch) {
    const myEngine = activeSyncEngine;
    if (!myEngine || myEngine.isDisposed()) return;
    const now = myEngine.getCalibratedServerNow();
    const cur = myEngine.getSnapshot().preferences ?? {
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

    myEngine.stagePreferences(nextPrefs, {
      baseVersion: cur.version > 0 ? cur.version : null,
      ...patch,
      updatedAt: now,
    });
    await myEngine.flushPushQueue();
  },
  };
});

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
