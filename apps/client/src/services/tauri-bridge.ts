import {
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

interface TauriInternalsLike {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternalsLike;
    __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
  }
}

type UnlistenFn = () => void;

const MAX_CONSUMED_INTENT_IDS = 512;

export class NativeBridgeService {
  private readonly consumedIntentIds = new Set<string>();
  private readonly eventListeners = new Map<string, Set<(payload: unknown) => void>>();
  private simulatedIntents: NativeIntent[] = [];
  private simulatedMacPermissions: MacPermissions = { accessibility: "granted" };
  private simulatedPinned = false;
  private simulatedOverrideMode: LaunchContext["mode"] | null = null;
  private simulatedOverridePlatform: Platform | null = null;
  private readonly invocationLog: Array<{ cmd: string; payload?: unknown; ts: number }> = [];

  isNativeTauri(): boolean {
    return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__?.invoke);
  }

  getInvocationLog(): ReadonlyArray<{ cmd: string; payload?: unknown; ts: number }> {
    return this.invocationLog;
  }

  clearInvocationLog(): void {
    this.invocationLog.length = 0;
  }

  /**
   * Unified single-argument `invoke(cmd, { payload })` wrapper per CONTRACT §7.
   */
  private async invoke<T>(cmd: string, payload?: unknown): Promise<T> {
    this.invocationLog.push({ cmd, payload, ts: Date.now() });
    if (this.isNativeTauri() && window.__TAURI_INTERNALS__) {
      const args = payload !== undefined ? { payload } : undefined;
      return (await window.__TAURI_INTERNALS__.invoke(cmd, args)) as T;
    }
    return this.invokeWebSimulator<T>(cmd, payload);
  }

  private async invokeWebSimulator<T>(cmd: string, payload?: unknown): Promise<T> {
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
        // Toggle permission in Web simulator so reviewers can test denied -> granted flow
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
            selectionId: (payload as HideSelectionWindowPayload | undefined)?.selectionId ?? null,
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
        this.simulatedOverrideMode = "main";
        return undefined as T;
      }
      default:
        throw new Error(`Unsupported command in Web simulator: ${cmd}`);
    }
  }

  private resolveSimulatedPlatform(): Platform {
    if (this.simulatedOverridePlatform) return this.simulatedOverridePlatform;
    if (typeof window !== "undefined") {
      const qs = new URLSearchParams(window.location.search);
      const p = qs.get("platform");
      if (p === "macos" || p === "android" || p === "ios" || p === "web") {
        return p;
      }
      const view = qs.get("view");
      if (view === "selection_panel") return "macos";
      if (view === "process_text_sheet") return "android";
    }
    return "web";
  }

  private resolveSimulatedLaunchMode(): LaunchContext["mode"] {
    if (this.simulatedOverrideMode) return this.simulatedOverrideMode;
    if (typeof window !== "undefined") {
      const qs = new URLSearchParams(window.location.search);
      const view = qs.get("view");
      if (view === "selection_panel" || view === "process_text_sheet" || view === "main") {
        return view;
      }
    }
    return "main";
  }

  private buildCapabilitiesForPlatform(platform: Platform): PlatformCapabilities {
    switch (platform) {
      case "macos":
        return {
          platform: "macos",
          supportsGlobalSelection: true,
          supportsFloatingMiniToolbar: true,
          supportsProcessTextMenu: false,
          supportsBackgroundSync: true,
          supportsAccessibilityPermission: true,
          appVersion: "0.1.0",
          osVersion: "macOS 15.3",
        };
      case "android":
        return {
          platform: "android",
          supportsGlobalSelection: true,
          supportsFloatingMiniToolbar: false,
          supportsProcessTextMenu: true,
          supportsBackgroundSync: true,
          supportsAccessibilityPermission: false,
          appVersion: "0.1.0",
          osVersion: "Android 16",
        };
      case "ios":
        // CONTRACT §1.1 & §7: SideStore single App ID, zero extensions, no global selection, no background sync!
        return {
          platform: "ios",
          supportsGlobalSelection: false,
          supportsFloatingMiniToolbar: false,
          supportsProcessTextMenu: false,
          supportsBackgroundSync: false,
          supportsAccessibilityPermission: false,
          appVersion: "0.1.0",
          osVersion: "iOS 26.0 (SideStore Single-ID)",
        };
      case "web":
        return {
          platform: "web",
          supportsGlobalSelection: false,
          supportsFloatingMiniToolbar: false,
          supportsProcessTextMenu: false,
          supportsBackgroundSync: true,
          supportsAccessibilityPermission: false,
          appVersion: "0.1.0",
          osVersion: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 48) : "Web",
        };
    }
  }

  /* ======================== Public Typed Commands ======================== */

  async getPlatformCapabilities(): Promise<PlatformCapabilities> {
    const res = await this.invoke<unknown>(TAURI_COMMANDS.GET_PLATFORM_CAPABILITIES);
    return PlatformCapabilitiesSchema.parse(res);
  }

  async getLaunchContext(): Promise<LaunchContext> {
    const res = await this.invoke<unknown>(TAURI_COMMANDS.GET_LAUNCH_CONTEXT);
    return LaunchContextSchema.parse(res);
  }

  /**
   * Consumes pending native intents via `take_pending_native_intents()` and deduplicates by `intent.id`
   * (CONTRACT §7: guarantees zero duplicate execution across cold/warm wakeups).
   */
  async drainDeduplicatedIntents(): Promise<NativeIntent[]> {
    const raw = await this.invoke<unknown>(TAURI_COMMANDS.TAKE_PENDING_NATIVE_INTENTS);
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
    const res = await this.invoke<unknown>(TAURI_COMMANDS.GET_MAC_PERMISSIONS);
    return MacPermissionsSchema.parse(res);
  }

  async openMacAccessibilitySettings(): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.OPEN_MAC_ACCESSIBILITY_SETTINGS);
  }

  async setMacSelectionConfig(payload: MacSelectionConfigPayload): Promise<void> {
    const valid = MacSelectionConfigPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.SET_MAC_SELECTION_CONFIG, valid);
  }

  async expandSelectionWindow(
    payload: ExpandSelectionWindowPayload,
  ): Promise<ExpandSelectionWindowResponse> {
    const valid = ExpandSelectionWindowPayloadSchema.parse(payload);
    const res = await this.invoke<unknown>(TAURI_COMMANDS.EXPAND_SELECTION_WINDOW, valid);
    return ExpandSelectionWindowResponseSchema.parse(res);
  }

  async resizeSelectionWindow(payload: ResizeSelectionWindowPayload): Promise<void> {
    const valid = ResizeSelectionWindowPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.RESIZE_SELECTION_WINDOW, valid);
  }

  async hideSelectionWindow(payload: HideSelectionWindowPayload): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.HIDE_SELECTION_WINDOW, payload);
  }

  async setSelectionWindowPinned(payload: SetSelectionWindowPinnedPayload): Promise<void> {
    const valid = SetSelectionWindowPinnedPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.SET_SELECTION_WINDOW_PINNED, valid);
  }

  async promoteSelectionToMainWindow(
    payload: PromoteSelectionToMainWindowPayload,
  ): Promise<void> {
    const valid = PromoteSelectionToMainWindowPayloadSchema.parse(payload);
    await this.invoke<void>(TAURI_COMMANDS.PROMOTE_SELECTION_TO_MAIN_WINDOW, valid);
  }

  async dismissAndroidSheet(payload: DismissAndroidSheetPayload): Promise<void> {
    await this.invoke<void>(TAURI_COMMANDS.DISMISS_ANDROID_SHEET, payload);
  }

  /* ======================== Events Subscription ======================== */

  onIntentQueued(handler: () => void): UnlistenFn {
    return this.subscribeRawEvent(TAURI_EVENTS.NATIVE_INTENT_QUEUED, () => handler());
  }

  onMacSelectionToolbarShow(handler: (ev: MacSelectionToolbarEvent) => void): UnlistenFn {
    return this.subscribeRawEvent(TAURI_EVENTS.MAC_SELECTION_TOOLBAR_SHOW, (raw) => {
      const parsed = MacSelectionToolbarEventSchema.safeParse(raw);
      if (parsed.success) handler(parsed.data);
    });
  }

  onSelectionWindowHidden(handler: (ev: SelectionWindowHiddenEvent) => void): UnlistenFn {
    return this.subscribeRawEvent(TAURI_EVENTS.SELECTION_WINDOW_HIDDEN, (raw) => {
      const parsed = SelectionWindowHiddenEventSchema.safeParse(raw);
      if (parsed.success) handler(parsed.data);
    });
  }

  onMacPermissionChanged(handler: (ev: MacPermissionChangedEvent) => void): UnlistenFn {
    return this.subscribeRawEvent(TAURI_EVENTS.MAC_PERMISSION_CHANGED, (raw) => {
      const parsed = MacPermissionChangedEventSchema.safeParse(raw);
      if (parsed.success) handler(parsed.data);
    });
  }

  private subscribeRawEvent(
    eventName: string,
    cb: (payload: unknown) => void,
  ): UnlistenFn {
    let set = this.eventListeners.get(eventName);
    if (!set) {
      set = new Set();
      this.eventListeners.set(eventName, set);
    }
    set.add(cb);

    const domHandler = (e: Event) => {
      cb((e as CustomEvent).detail);
    };
    if (typeof window !== "undefined") {
      window.addEventListener(eventName, domHandler);
    }

    return () => {
      set?.delete(cb);
      if (typeof window !== "undefined") {
        window.removeEventListener(eventName, domHandler);
      }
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
    this.emitSimulatedEvent(TAURI_EVENTS.MAC_PERMISSION_CHANGED, { accessibility });
  }

  enqueueSimulatedIntent(intent: NativeIntent): void {
    this.simulatedIntents.push(intent);
    // CONTRACT §7: ONLY emit `native://intent-queued` as wakeup signal!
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
    const listeners = this.eventListeners.get(eventName);
    if (listeners) {
      for (const cb of listeners) {
        cb(payload);
      }
    }
  }
}

export const nativeBridge = new NativeBridgeService();
