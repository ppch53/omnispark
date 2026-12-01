import { invoke as tauriCoreInvoke } from "@tauri-apps/api/core";
import { listen as tauriEventListen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fetch as nativeHttpFetch } from "@tauri-apps/plugin-http";
import { registerSecureCredentialBackend } from "../lib/local-vault.js";
import { NativeCredentialBackend } from "../lib/native-credential-backend.js";
import {
  AuthTokenResponseSchema,
  ExpandSelectionWindowPayloadSchema,
  ExpandSelectionWindowResponseSchema,
  LaunchContextSchema,
  MacPermissionChangedEventSchema,
  MacPermissionsSchema,
  MacSelectionConfigPayloadSchema,
  MacSelectionToolbarEventSchema,
  PlatformCapabilitiesSchema,
  PromoteSelectionToMainWindowPayloadSchema,
  ResizeSelectionWindowPayloadSchema,
  SelectionWindowHiddenEventSchema,
  SetSelectionWindowPinnedPayloadSchema,
  TAURI_COMMANDS,
  TAURI_EVENTS,
  TakePendingIntentsResponseSchema,
  type AndroidProcessTextEvent,
  type AuthTokenResponse,
  type DismissAndroidSheetPayload,
  type ExpandSelectionWindowPayload,
  type ExpandSelectionWindowResponse,
  type HideSelectionWindowPayload,
  type LaunchContext,
  type MacPermissionChangedEvent,
  type MacPermissions,
  type MacSelectionConfigPayload,
  type MacSelectionToolbarEvent,
  type NativeIntent,
  type Platform,
  type PlatformCapabilities,
  type PromoteSelectionToMainWindowPayload,
  type ResizeSelectionWindowPayload,
  type SelectionWindowHiddenEvent,
  type SetSelectionWindowPinnedPayload,
} from "@omnispark/shared";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

type UnlistenFn = () => void;

/**
 * Injectable Tauri v2 runtime abstraction:
 * - In production Tauri WebViews, delegates directly to `@tauri-apps/api/core#invoke` and `@tauri-apps/api/event#listen`.
 * - In tests, allows deterministic simulation of real native `emit_to` events without DOM CustomEvent workarounds.
 */
export interface TauriRuntimeAdapter {
  getWindowLabel?: () => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  listen: <T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ) => Promise<UnlistenFn>;
}

const defaultTauriRuntime: TauriRuntimeAdapter = {
  getWindowLabel: () => getCurrentWindow().label,
  invoke: (cmd, args) => tauriCoreInvoke(cmd, args),
  listen: (event, handler) => tauriEventListen(event, handler),
};

const MAX_CONSUMED_INTENT_IDS = 512;

export class NativeBridgeService {
  private readonly consumedIntentIds = new Set<string>();
  private readonly webSimListeners = new Map<
    string,
    Set<(payload: unknown) => void>
  >();
  private simulatedIntents: NativeIntent[] = [];
  private simulatedMacPermissions: MacPermissions = { accessibility: "granted" };
  private simulatedPinned = false;
  private simulatedOverrideMode: LaunchContext["mode"] | null = null;
  private simulatedOverridePlatform: Platform | null = null;
  private customTauriRuntime: TauriRuntimeAdapter | null = null;
  private credentialBackend: NativeCredentialBackend | null = null;
  private credentialInitialization: Promise<void> | null = null;
  private readonly invocationLog: Array<{
    cmd: string;
    payload?: unknown;
    ts: number;
  }> = [];

  /**
   * Injects a mock/custom Tauri v2 runtime (used by tests to exercise the real Tauri listen/invoke codepath).
   * Pass `null` to restore automatic runtime detection.
   */
  setTauriRuntimeForTests(runtime: TauriRuntimeAdapter | null): void {
    this.customTauriRuntime = runtime;
    this.credentialBackend = null;
    this.credentialInitialization = null;
  }

  isNativeTauri(): boolean {
    if (this.customTauriRuntime !== null) return true;
    return (
      typeof window !== "undefined" &&
      Boolean(window.__TAURI_INTERNALS__?.invoke)
    );
  }

  private getTauriRuntime(): TauriRuntimeAdapter {
    return this.customTauriRuntime ?? defaultTauriRuntime;
  }

  async fetchDirectUpstream(url: string, init: RequestInit): Promise<Response> {
    if (this.customTauriRuntime) {
      // Keep injected runtimes fully local in tests; a transport can model a
      // native response separately from the CSP-restricted browser transport.
      return (this.customTauriRuntime.fetch ?? fetch)(url, init);
    }
    // Rust transport avoids WebView CORS. Capability scopes still restrict the
    // destination; redirects and ambient Cookie storage remain disabled.
    return nativeHttpFetch(url, { ...init, maxRedirections: 0, connectTimeout: 5_000 });
  }

  /** Uses the native window label, never a URL parameter or Android launch mode. */
  isMainWindow(): boolean {
    if (!this.isNativeTauri()) return true;
    try {
      return this.getTauriRuntime().getWindowLabel?.() === "main";
    } catch {
      return false;
    }
  }

  isReadOnlyCredentialWindow(): boolean {
    return this.isNativeTauri() && !this.isMainWindow();
  }

  async initializeSecureCredentialStorage(): Promise<void> {
    if (!this.isNativeTauri()) return;
    if (!this.credentialInitialization) {
      let backend = this.credentialBackend;
      if (!backend) {
        backend = new NativeCredentialBackend(this.getTauriRuntime(), this.isMainWindow());
        this.credentialBackend = backend;
        // Register before awaiting load so a concurrent logout can invalidate the
        // pending snapshot and enqueue durable removals on the same backend.
        registerSecureCredentialBackend(backend);
      }
      this.credentialInitialization = backend.hydrate().catch((error: unknown) => {
        this.credentialInitialization = null;
        throw error;
      });
    }
    await this.credentialInitialization;
  }

  async reloadSecureCredentials(
    expectedSession?: { userId: string; deviceId: string },
    beforeReplace?: (tokens: AuthTokenResponse | null) => boolean,
  ): Promise<void> {
    await this.initializeSecureCredentialStorage();
    await this.credentialBackend?.reload((entries) => {
      const raw = entries.get("session:native_tokens");
      const tokens = raw ? AuthTokenResponseSchema.parse(JSON.parse(raw)) : null;
      // Reject an account/device switch before replacing the view's cache.
      if (tokens && expectedSession && (tokens.user.id !== expectedSession.userId || tokens.deviceId !== expectedSession.deviceId)) return false;
      return beforeReplace?.(tokens) ?? true;
    });
  }

  async openOAuthUrl(url: string): Promise<void> {
    if (!this.isNativeTauri() || !this.isMainWindow()) {
      throw new Error("请在主窗口发起原生登录");
    }
    // OAuth URLs and secure-store values never enter the diagnostic invocation log.
    await this.getTauriRuntime().invoke("open_oauth_url", { payload: { url } });
  }

  async startOAuthLoopback(): Promise<{ port: number; redirectUri: string }> {
    if (!this.isNativeTauri() || !this.isMainWindow()) {
      throw new Error("请在主窗口发起原生登录");
    }
    const result = await this.getTauriRuntime().invoke<{ port: number; redirectUri: string }>("start_oauth_loopback");
    if (!Number.isInteger(result?.port) || result.port < 1024 || result.port > 65535 ||
      result.redirectUri !== `http://127.0.0.1:${result.port}/auth/callback`) {
      throw new Error("原生 OAuth 回调监听地址无效");
    }
    return result;
  }

  getInvocationLog(): ReadonlyArray<{
    cmd: string;
    payload?: unknown;
    ts: number;
  }> {
    return this.invocationLog;
  }

  clearInvocationLog(): void {
    this.invocationLog.length = 0;
  }

  resetConsumedIntentDeduplication(): void {
    this.consumedIntentIds.clear();
  }

  /**
   * Unified single-argument `invoke(cmd, { payload })` wrapper per CONTRACT §7.
   */
  private async invoke<T>(cmd: string, payload?: unknown): Promise<T> {
    this.invocationLog.push({ cmd, payload, ts: Date.now() });
    if (this.isNativeTauri()) {
      const args = payload !== undefined ? { payload } : undefined;
      return await this.getTauriRuntime().invoke<T>(cmd, args);
    }
    return this.invokeWebSimulator<T>(cmd, payload);
  }

  private async invokeWebSimulator<T>(
    cmd: string,
    payload?: unknown,
  ): Promise<T> {
    switch (cmd) {
      case TAURI_COMMANDS.GET_PLATFORM_CAPABILITIES: {
        const platform = this.resolveSimulatedPlatform();
        const caps = this.buildCapabilitiesForPlatform(platform);
        return PlatformCapabilitiesSchema.parse(caps) as T;
      }
      case TAURI_COMMANDS.GET_LAUNCH_CONTEXT: {
        const mode = this.resolveSimulatedLaunchMode();
        return LaunchContextSchema.parse({ mode }) as T;
      }
      case TAURI_COMMANDS.TAKE_PENDING_NATIVE_INTENTS: {
        const batch = [...this.simulatedIntents];
        this.simulatedIntents = [];
        return TakePendingIntentsResponseSchema.parse({ intents: batch }) as T;
      }
      case TAURI_COMMANDS.GET_MAC_PERMISSIONS:
        return MacPermissionsSchema.parse(this.simulatedMacPermissions) as T;
      case TAURI_COMMANDS.OPEN_MAC_ACCESSIBILITY_SETTINGS:
        this.simulatedMacPermissions = { accessibility: "granted" };
        this.emitSimulatedEvent(
          TAURI_EVENTS.MAC_PERMISSION_CHANGED,
          this.simulatedMacPermissions,
        );
        return undefined as T;
      case TAURI_COMMANDS.SET_MAC_SELECTION_CONFIG:
        MacSelectionConfigPayloadSchema.parse(payload);
        return undefined as T;
      case TAURI_COMMANDS.EXPAND_SELECTION_WINDOW: {
        const p = ExpandSelectionWindowPayloadSchema.parse(payload);
        return ExpandSelectionWindowResponseSchema.parse({
          placement: "below",
          frame: { x: 240, y: 180, width: p.width, height: p.height },
        }) as T;
      }
      case TAURI_COMMANDS.RESIZE_SELECTION_WINDOW:
        ResizeSelectionWindowPayloadSchema.parse(payload);
        return undefined as T;
      case TAURI_COMMANDS.HIDE_SELECTION_WINDOW:
        if (!this.simulatedPinned) {
          this.emitSimulatedEvent(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, {
            selectionId:
              (payload as HideSelectionWindowPayload | undefined)
                ?.selectionId ?? null,
            reason: "command",
          } satisfies SelectionWindowHiddenEvent);
        }
        return undefined as T;
      case TAURI_COMMANDS.SET_SELECTION_WINDOW_PINNED: {
        const p = SetSelectionWindowPinnedPayloadSchema.parse(payload);
        this.simulatedPinned = p.pinned;
        return undefined as T;
      }
      case TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW: {
        const p = PromoteSelectionToMainWindowPayloadSchema.parse(payload);
        this.simulatedOverrideMode = "main";
        this.enqueueSimulatedIntent({
          id: `intent-open-${crypto.randomUUID()}`,
          receivedAt: Date.now(),
          kind: "open_conversation",
          payload: {
            conversationId: p.conversationId,
            focusMessageId: p.focusMessageId ?? null,
          },
        });
        return undefined as T;
      }
      case TAURI_COMMANDS.DISMISS_ANDROID_SHEET: {
        this.emitSimulatedEvent(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, {
          selectionId: null,
          reason: "command",
        } satisfies SelectionWindowHiddenEvent);
        return undefined as T;
      }
      default:
        throw new Error(`Unsupported simulated Tauri command: ${cmd}`);
    }
  }

  private resolveSimulatedLaunchMode(): LaunchContext["mode"] {
    if (this.simulatedOverrideMode) return this.simulatedOverrideMode;
    if (typeof window !== "undefined") {
      const view = new URLSearchParams(window.location.search).get("view");
      if (view === "selection_panel") return "selection_panel";
      if (view === "process_text_sheet") return "process_text_sheet";
    }
    return "main";
  }

  private resolveSimulatedPlatform(): Platform {
    if (this.simulatedOverridePlatform) return this.simulatedOverridePlatform;
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const explicit = params.get("platform");
      if (
        explicit === "macos" ||
        explicit === "android" ||
        explicit === "ios" ||
        explicit === "web"
      ) {
        return explicit;
      }
      const view = params.get("view");
      if (view === "selection_panel") return "macos";
      if (view === "process_text_sheet") return "android";
    }
    return "web";
  }

  private buildCapabilitiesForPlatform(
    platform: Platform,
  ): PlatformCapabilities {
    if (platform === "macos") {
      return {
        platform: "macos",
        supportsGlobalSelection: true,
        supportsFloatingMiniToolbar: true,
        supportsProcessTextMenu: false,
        supportsBackgroundSync: true,
        supportsAccessibilityPermission: true,
        appVersion: "0.1.0-m1",
        osVersion: "macOS 15.x",
      };
    }
    if (platform === "android") {
      return {
        platform: "android",
        supportsGlobalSelection: true,
        supportsFloatingMiniToolbar: false,
        supportsProcessTextMenu: true,
        supportsBackgroundSync: true,
        supportsAccessibilityPermission: false,
        appVersion: "0.1.0-m1",
        osVersion: "Android 15",
      };
    }
    if (platform === "ios") {
      return {
        platform: "ios",
        supportsGlobalSelection: false,
        supportsFloatingMiniToolbar: false,
        supportsProcessTextMenu: false,
        supportsBackgroundSync: false,
        supportsAccessibilityPermission: false,
        appVersion: "0.1.0-m1",
        osVersion: "iOS 18 (SideStore)",
      };
    }
    return {
      platform: "web",
      supportsGlobalSelection: false,
      supportsFloatingMiniToolbar: false,
      supportsProcessTextMenu: false,
      supportsBackgroundSync: false,
      supportsAccessibilityPermission: false,
      appVersion: "0.1.0-m1",
      osVersion: "Web Browser",
    };
  }

  /* ======================== Public Typed Commands ======================== */

  async getPlatformCapabilities(): Promise<PlatformCapabilities> {
    const raw = await this.invoke<unknown>(
      TAURI_COMMANDS.GET_PLATFORM_CAPABILITIES,
    );
    return PlatformCapabilitiesSchema.parse(raw);
  }

  async getLaunchContext(): Promise<LaunchContext> {
    const raw = await this.invoke<unknown>(TAURI_COMMANDS.GET_LAUNCH_CONTEXT);
    return LaunchContextSchema.parse(raw);
  }

  /**
   * Drains queued native intents and deduplicates strictly by `intent.id` (CONTRACT §7).
   */
  async drainDeduplicatedIntents(): Promise<NativeIntent[]> {
    const raw = await this.invoke<unknown>(
      TAURI_COMMANDS.TAKE_PENDING_NATIVE_INTENTS,
    );
    const parsed = TakePendingIntentsResponseSchema.parse(raw);
    const fresh: NativeIntent[] = [];
    for (const intent of parsed.intents) {
      if (this.consumedIntentIds.has(intent.id)) continue;
      this.consumedIntentIds.add(intent.id);
      if (this.consumedIntentIds.size > MAX_CONSUMED_INTENT_IDS) {
        const oldest = this.consumedIntentIds.values().next().value;
        if (oldest) this.consumedIntentIds.delete(oldest);
      }
      fresh.push(intent);
    }
    return fresh;
  }

  async getMacPermissions(): Promise<MacPermissions> {
    const raw = await this.invoke<unknown>(TAURI_COMMANDS.GET_MAC_PERMISSIONS);
    return MacPermissionsSchema.parse(raw);
  }

  async openMacAccessibilitySettings(): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.OPEN_MAC_ACCESSIBILITY_SETTINGS);
  }

  async setMacSelectionConfig(
    payload: MacSelectionConfigPayload,
  ): Promise<void> {
    const valid = MacSelectionConfigPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.SET_MAC_SELECTION_CONFIG, valid);
  }

  async expandSelectionWindow(
    payload: ExpandSelectionWindowPayload,
  ): Promise<ExpandSelectionWindowResponse> {
    const valid = ExpandSelectionWindowPayloadSchema.parse(payload);
    const raw = await this.invoke<unknown>(
      TAURI_COMMANDS.EXPAND_SELECTION_WINDOW,
      valid,
    );
    return ExpandSelectionWindowResponseSchema.parse(raw);
  }

  async resizeSelectionWindow(
    payload: ResizeSelectionWindowPayload,
  ): Promise<void> {
    const valid = ResizeSelectionWindowPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.RESIZE_SELECTION_WINDOW, valid);
  }

  async hideSelectionWindow(
    payload: HideSelectionWindowPayload,
  ): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.HIDE_SELECTION_WINDOW, payload);
  }

  async setSelectionWindowPinned(
    payload: SetSelectionWindowPinnedPayload,
  ): Promise<void> {
    const valid = SetSelectionWindowPinnedPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.SET_SELECTION_WINDOW_PINNED, valid);
  }

  async promoteSelectionToMainWindow(
    payload: PromoteSelectionToMainWindowPayload,
  ): Promise<void> {
    const valid = PromoteSelectionToMainWindowPayloadSchema.parse(payload);
    await this.invoke<void>(
      TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW,
      valid,
    );
  }

  async dismissAndroidSheet(
    payload: DismissAndroidSheetPayload,
  ): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.DISMISS_ANDROID_SHEET, payload);
  }

  /* ======================== Events Subscription (Real Tauri listen vs Web Simulator) ======================== */

  onIntentQueued(handler: () => void): UnlistenFn {
    return this.subscribeEvent(TAURI_EVENTS.NATIVE_INTENT_QUEUED, () =>
      handler(),
    );
  }

  onMacSelectionToolbarShow(
    handler: (ev: MacSelectionToolbarEvent) => void,
  ): UnlistenFn {
    return this.subscribeEvent(
      TAURI_EVENTS.MAC_SELECTION_TOOLBAR_SHOW,
      (raw) => {
        const parsed = MacSelectionToolbarEventSchema.safeParse(raw);
        if (parsed.success) handler(parsed.data);
      },
    );
  }

  onSelectionWindowHidden(
    handler: (ev: SelectionWindowHiddenEvent) => void,
  ): UnlistenFn {
    return this.subscribeEvent(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, (raw) => {
      const parsed = SelectionWindowHiddenEventSchema.safeParse(raw);
      if (parsed.success) handler(parsed.data);
    });
  }

  onMacPermissionChanged(
    handler: (ev: MacPermissionChangedEvent) => void,
  ): UnlistenFn {
    return this.subscribeEvent(TAURI_EVENTS.MAC_PERMISSION_CHANGED, (raw) => {
      const parsed = MacPermissionChangedEventSchema.safeParse(raw);
      if (parsed.success) handler(parsed.data);
    });
  }

  /**
   * Cleanly separates real Tauri v2 `@tauri-apps/api/event#listen` from Web simulator listeners (GPT Blocker #5).
   * Handles race-safe cleanup if unsubscribed before the async Tauri `listen()` promise resolves.
   */
  private subscribeEvent(
    eventName: string,
    cb: (payload: unknown) => void,
  ): UnlistenFn {
    if (this.isNativeTauri()) {
      let unsubscribed = false;
      let tauriUnlisten: UnlistenFn | null = null;

      void this.getTauriRuntime()
        .listen<unknown>(eventName, (event) => {
          if (!unsubscribed) {
            cb(event.payload);
          }
        })
        .then((unlisten) => {
          if (unsubscribed) {
            unlisten();
          } else {
            tauriUnlisten = unlisten;
          }
        })
        .catch(() => {
          // Ignore registration error if window closes during setup
        });

      return () => {
        unsubscribed = true;
        tauriUnlisten?.();
        tauriUnlisten = null;
      };
    }

    // Web preview / test simulator mode (strictly isolated from Tauri native event bus)
    let set = this.webSimListeners.get(eventName);
    if (!set) {
      set = new Set();
      this.webSimListeners.set(eventName, set);
    }
    set.add(cb);

    return () => {
      set?.delete(cb);
    };
  }

  /* ======================== Web Preview Simulator Helpers ======================== */

  setSimulatedEnvironment(
    mode: LaunchContext["mode"],
    platform: Platform,
  ): void {
    this.simulatedOverrideMode = mode;
    this.simulatedOverridePlatform = platform;
  }

  setSimulatedMacPermission(accessibility: "granted" | "denied"): void {
    this.simulatedMacPermissions = { accessibility };
    this.emitSimulatedEvent(TAURI_EVENTS.MAC_PERMISSION_CHANGED, {
      accessibility,
    });
  }

  enqueueSimulatedIntent(intent: NativeIntent): void {
    this.simulatedIntents.push(intent);
    this.emitSimulatedEvent(TAURI_EVENTS.NATIVE_INTENT_QUEUED, {});
  }

  triggerSimulatedMacSelection(text?: string): MacSelectionToolbarEvent {
    const ev: MacSelectionToolbarEvent = {
      selectionId: `sel-${crypto.randomUUID().slice(0, 8)}`,
      text:
        text ??
        "Quantum entanglement is a physical phenomenon that occurs when a group of particles are generated or interact in ways such that the quantum state of each particle cannot be described independently.",
      truncated: false,
      anchorRect: { x: 260, y: 140, width: 320, height: 28 },
      monitor: {
        scaleFactor: 2,
        workArea: { x: 0, y: 25, width: 1512, height: 920 },
      },
      placement: "below",
      sourceApp: "com.apple.Safari",
      sourceAppName: "Safari",
      selectionMethod: "ax",
    };
    this.emitSimulatedEvent(TAURI_EVENTS.MAC_SELECTION_TOOLBAR_SHOW, ev);
    return ev;
  }

  triggerSimulatedAndroidProcessText(
    opts?: Partial<AndroidProcessTextEvent>,
  ): void {
    const readOnlyFromUrl =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("readOnly") === "true"
        : false;
    this.enqueueSimulatedIntent({
      id: `intent-pt-${crypto.randomUUID().slice(0, 8)}`,
      receivedAt: Date.now(),
      kind: "android_process_text",
      payload: {
        text:
          opts?.text ??
          "Zero-copy serialization minimizes CPU overhead by mapping wire buffers directly onto typed memory layouts.",
        truncated: opts?.truncated ?? false,
        presetId: opts?.presetId ?? "translate",
        readOnly: opts?.readOnly ?? readOnlyFromUrl,
        sourcePackage: opts?.sourcePackage ?? "com.tencent.mm",
      },
    });
  }

  emitSimulatedEvent(eventName: string, payload: unknown): void {
    const listeners = this.webSimListeners.get(eventName);
    if (listeners) {
      for (const cb of listeners) {
        cb(payload);
      }
    }
  }
}

export const nativeBridge = new NativeBridgeService();
