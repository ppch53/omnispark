import {
  AuthTokenResponseSchema,
  SafeHttpUrlSchema,
  type AuthTokenResponse,
  type Platform,
  type ProviderKind,
  type WebSessionResponse,
} from "@omnispark/shared";

const SYNC_CACHE_PREFIX = "omnispark.sync_cache.v2.";
const DRAFTS_PREFIX = "omnispark.composer_drafts.v2.";

// Legacy v1 keys that must never hold plaintext secrets — proactively wiped on purge
const LEGACY_KEYS_TO_SCRUB = [
  "omnispark.local_direct_keys.v1",
  "omnispark.oauth_leg_a.v1",
  "omnispark.native_tokens.v1",
  "omnispark.web_session.v1",
  "omnispark.sync_cache.v1",
  "omnispark.composer_drafts.v1",
] as const;

const LEG_A_TTL_MS = 10 * 60 * 1000;

export interface PendingLegAOAuthState {
  provider: "github" | "google";
  state: string;
  codeVerifier: string;
  platform: Platform;
  appCallbackMode: "app_link" | "loopback" | "custom_scheme";
  createdAt: number;
  expiresAt: number;
}

export interface BoundDirectCredential {
  apiKey: string;
  /** Exact upstream origin (e.g. https://api.openai.com) explicitly confirmed when the key was entered */
  confirmedOrigin: string;
}

/**
 * Pluggable OS Keychain / Keystore adapter (wired in M3 Tauri native builds).
 * Security invariant (CONTRACT §1.2 & GPT Blocker #3):
 * - When no OS secure store is registered (e.g. Web builds), real credentials (direct API keys,
 *   native bearer tokens, PKCE verifiers) are held STRICTLY IN MEMORY and NEVER persisted to
 *   `localStorage` or `sessionStorage`.
 */
export interface SecureCredentialBackend {
  readonly isPersistentOsKeychain: boolean;
  readonly canPersistSessionCache?: boolean;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clearPrefix(prefix: string): void;
  flush?(): Promise<void>;
  captureWrites?<T>(operation: () => T): CredentialWriteOperation<T>;
  getPendingWriteRetryAt?(key: string): number | null;
  retryPendingWrite?(key: string): Promise<void>;
  subscribePendingWrites?(listener: (key: string) => void): () => void;
}

export interface CredentialWriteOperation<T> {
  value: T;
  completion: Promise<void>;
}

class EphemeralMemoryCredentialBackend implements SecureCredentialBackend {
  readonly isPersistentOsKeychain = false;
  private readonly store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clearPrefix(prefix: string): void {
    for (const k of [...this.store.keys()]) {
      if (k.startsWith(prefix)) {
        this.store.delete(k);
      }
    }
  }
}

let activeSecureBackend: SecureCredentialBackend =
  new EphemeralMemoryCredentialBackend();

export function registerSecureCredentialBackend(
  backend: SecureCredentialBackend,
): void {
  activeSecureBackend = backend;
}

export function resetSecureCredentialBackendForTests(): void {
  activeSecureBackend = new EphemeralMemoryCredentialBackend();
}

export function hasPersistentSecureStorage(): boolean {
  return activeSecureBackend.isPersistentOsKeychain;
}

/** Capture synchronous mutations now and wait only for their native writes. */
export function captureSecureCredentialWrites<T>(operation: () => T): CredentialWriteOperation<T> {
  const captured = activeSecureBackend.captureWrites?.(operation) ?? (() => {
    const value = operation();
    return { value, completion: activeSecureBackend.flush?.() ?? Promise.resolve() };
  })();
  // Logout captures its writes before queuing network work, and awaits them later.
  void captured.completion.catch(() => undefined);
  return captured;
}

export async function flushSecureCredentialWrites<T = void>(operation?: () => T): Promise<T> {
  if (!operation) {
    await activeSecureBackend.flush?.();
    return undefined as T;
  }
  const captured = captureSecureCredentialWrites(operation);
  await captured.completion;
  return captured.value;
}

function safeGetNonSecretStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readNonSecretJson<T>(key: string, fallback: T): T {
  const storage = safeGetNonSecretStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeNonSecretJson(key: string, value: unknown): void {
  const storage = safeGetNonSecretStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function scrubLegacyAndSecretKeysFromLocalStorage(): void {
  const storage = safeGetNonSecretStorage();
  if (!storage) return;
  try {
    for (const legacyKey of LEGACY_KEYS_TO_SCRUB) {
      storage.removeItem(legacyKey);
    }
  } catch {
    // Ignore storage errors
  }
}

export function defaultDirectBaseUrl(kind: ProviderKind): string {
  switch (kind) {
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "anthropic":
      return "https://api.anthropic.com";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "openai_compatible":
      return "https://api.openai.com/v1";
  }
}

/**
 * Exact direct upstream origins authorized in production Web CSP (`index.html` & server `static.ts`).
 * Custom third-party direct origins are blocked in Web builds (use `vps_proxy` or M3 native builds).
 */
export const AUTHORIZED_WEB_DIRECT_ORIGINS = [
  "https://api.openai.com",
  "https://generativelanguage.googleapis.com",
  "https://api.anthropic.com",
  "https://openrouter.ai",
] as const;

export function isAuthorizedWebDirectOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return (AUTHORIZED_WEB_DIRECT_ORIGINS as readonly string[]).includes(origin);
}

/**
 * Resolves and validates the canonical origin (`scheme://host[:port]`) for a direct upstream URL.
 * Rejects malformed URLs, non-http(s) protocols, and embedded credentials.
 */
export function resolveProviderUpstreamOrigin(
  kind: ProviderKind,
  baseUrl: string | null | undefined,
): string | null {
  const candidate = (baseUrl?.trim() || defaultDirectBaseUrl(kind)).replace(
    /\/+$/,
    "",
  );
  const parsed = SafeHttpUrlSchema.safeParse(candidate);
  if (!parsed.success) return null;
  try {
    return new URL(parsed.data).origin;
  } catch {
    return null;
  }
}

/* ======================== 1. Origin-Bound Direct API Key Vault ======================== */

const DIRECT_KEY_PREFIX = "direct_key:";

function directKeySlot(userId: string, providerId: string): string {
  return `${DIRECT_KEY_PREFIX}${userId}:${providerId}`;
}

/**
 * Local-only vault for `routeMode === 'direct'` provider API keys (CONTRACT §1.2 & §3.1):
 * - Keys are bound to `(userId, providerId, confirmedOrigin)` and NEVER uploaded to OmniSpark server.
 * - Persisted ONLY via OS Keychain/Keystore when available; otherwise kept strictly in JS memory
 *   (NEVER written to `localStorage`).
 * - Changing a provider's `baseUrl` origin invalidates reuse of the previous key until re-confirmed.
 */
export const localDirectKeyVault = {
  getBoundCredential(
    userId: string,
    providerId: string,
  ): BoundDirectCredential | null {
    const raw = activeSecureBackend.getItem(directKeySlot(userId, providerId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<BoundDirectCredential>;
      if (
        typeof parsed.apiKey === "string" &&
        parsed.apiKey.length > 0 &&
        typeof parsed.confirmedOrigin === "string" &&
        parsed.confirmedOrigin.length > 0
      ) {
        return {
          apiKey: parsed.apiKey,
          confirmedOrigin: parsed.confirmedOrigin,
        };
      }
      return null;
    } catch {
      return null;
    }
  },

  /**
   * Returns the bound credential ONLY if its `confirmedOrigin` strictly matches `expectedOrigin`.
   */
  getCredentialForOrigin(
    userId: string,
    providerId: string,
    expectedOrigin: string | null,
  ): BoundDirectCredential | null {
    if (!expectedOrigin) return null;
    const bound = this.getBoundCredential(userId, providerId);
    if (!bound) return null;
    if (bound.confirmedOrigin !== expectedOrigin) {
      return null;
    }
    return bound;
  },

  getKey(
    userId: string,
    providerId: string,
    expectedOrigin?: string | null,
  ): string | null {
    if (expectedOrigin !== undefined) {
      return (
        this.getCredentialForOrigin(userId, providerId, expectedOrigin)
          ?.apiKey ?? null
      );
    }
    return this.getBoundCredential(userId, providerId)?.apiKey ?? null;
  },

  setKey(
    userId: string,
    providerId: string,
    apiKey: string,
    confirmedOrigin: string,
  ): void {
    const trimmed = apiKey.trim();
    const slot = directKeySlot(userId, providerId);
    if (!trimmed) {
      activeSecureBackend.removeItem(slot);
      return;
    }
    const record: BoundDirectCredential = {
      apiKey: trimmed,
      confirmedOrigin,
    };
    activeSecureBackend.setItem(slot, JSON.stringify(record));
  },

  /**
   * Invalidates stored key if the provider's upstream origin changed without explicit re-entry.
   */
  invalidateIfOriginChanged(
    userId: string,
    providerId: string,
    nextOrigin: string | null,
  ): boolean {
    const existing = this.getBoundCredential(userId, providerId);
    if (!existing) return false;
    if (!nextOrigin || existing.confirmedOrigin !== nextOrigin) {
      this.removeKey(userId, providerId);
      return true;
    }
    return false;
  },

  removeKey(userId: string, providerId: string): void {
    activeSecureBackend.removeItem(directKeySlot(userId, providerId));
  },

  hasKey(
    userId: string,
    providerId: string,
    expectedOrigin?: string | null,
  ): boolean {
    return Boolean(this.getKey(userId, providerId, expectedOrigin));
  },

  getKeyHint(
    userId: string,
    providerId: string,
    expectedOrigin?: string | null,
  ): string | null {
    const k = this.getKey(userId, providerId, expectedOrigin);
    if (!k) return null;
    if (k.length <= 8) return "••••";
    return `${k.slice(0, 4)}…${k.slice(-4)}`;
  },

  clearForUser(userId: string): void {
    activeSecureBackend.clearPrefix(`${DIRECT_KEY_PREFIX}${userId}:`);
  },

  clearAll(): void {
    activeSecureBackend.clearPrefix(DIRECT_KEY_PREFIX);
  },
};

/* ======================== 2. Leg A OAuth PKCE Vault (Never localStorage) ======================== */

const OAUTH_LEG_A_SLOT = "oauth_leg_a:pending";

export const legAOAuthVault = {
  save(
    entry: Omit<PendingLegAOAuthState, "createdAt" | "expiresAt">,
  ): PendingLegAOAuthState {
    const now = Date.now();
    const record: PendingLegAOAuthState = {
      ...entry,
      createdAt: now,
      expiresAt: now + LEG_A_TTL_MS,
    };
    activeSecureBackend.setItem(OAUTH_LEG_A_SLOT, JSON.stringify(record));
    return record;
  },

  consumeMatching(state: string): PendingLegAOAuthState | null {
    const raw = activeSecureBackend.getItem(OAUTH_LEG_A_SLOT);
    activeSecureBackend.removeItem(OAUTH_LEG_A_SLOT);
    if (!raw) return null;
    try {
      const record = JSON.parse(raw) as PendingLegAOAuthState;
      if (Date.now() > record.expiresAt) return null;
      if (record.state !== state) return null;
      return record;
    } catch {
      return null;
    }
  },

  clear(): void {
    activeSecureBackend.removeItem(OAUTH_LEG_A_SLOT);
  },
};

export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
  state: string;
}> {
  const verifierBytes = new Uint8Array(36);
  crypto.getRandomValues(verifierBytes);
  const codeVerifier = toBase64Url(verifierBytes);

  const stateBytes = new Uint8Array(24);
  crypto.getRandomValues(stateBytes);
  const state = toBase64Url(stateBytes);

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(codeVerifier),
  );
  const codeChallenge = toBase64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge, state };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/* ======================== 3. Per-User Isolated Session & Sync Cache ======================== */

const NATIVE_TOKENS_SLOT = "session:native_tokens";
let inMemoryWebSession: WebSessionResponse | null = null;

interface OwnedSyncCacheEnvelope<T> {
  ownerUserId: string;
  snapshot: T;
}

function syncCacheKey(userId: string): string {
  return `${SYNC_CACHE_PREFIX}${encodeURIComponent(userId)}`;
}

function draftsCacheKey(userId: string): string {
  return `${DRAFTS_PREFIX}${encodeURIComponent(userId)}`;
}

export const sessionStorageVault = {
  getNativeTokens(): AuthTokenResponse | null {
    const raw = activeSecureBackend.getItem(NATIVE_TOKENS_SLOT);
    if (!raw) return null;
    try {
      return AuthTokenResponseSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  },

  setNativeTokens(tokens: AuthTokenResponse | null): void {
    if (!tokens) {
      activeSecureBackend.removeItem(NATIVE_TOKENS_SLOT);
    } else {
      activeSecureBackend.setItem(NATIVE_TOKENS_SLOT, JSON.stringify(tokens));
    }
  },

  getPendingNativeTokenWriteRetryAt(): number | null {
    return activeSecureBackend.getPendingWriteRetryAt?.(NATIVE_TOKENS_SLOT) ?? null;
  },

  retryPendingNativeTokenWrite(): Promise<void> {
    return activeSecureBackend.retryPendingWrite?.(NATIVE_TOKENS_SLOT) ?? Promise.resolve();
  },

  onNativeTokenWriteChange(listener: () => void): () => void {
    return activeSecureBackend.subscribePendingWrites?.((key) => {
      if (key === NATIVE_TOKENS_SLOT) listener();
    }) ?? (() => undefined);
  },

  getWebSession(): WebSessionResponse | null {
    return inMemoryWebSession;
  },

  setWebSession(session: WebSessionResponse | null): void {
    inMemoryWebSession = session;
  },

  /**
   * Reads user-isolated sync snapshot ONLY if stored owner matches `userId`.
   */
  getSyncSnapshot<T>(userId: string): T | null {
    if (!userId || activeSecureBackend.canPersistSessionCache === false) return null;
    const envelope = readNonSecretJson<OwnedSyncCacheEnvelope<T> | null>(
      syncCacheKey(userId),
      null,
    );
    if (!envelope || envelope.ownerUserId !== userId) {
      return null;
    }
    return envelope.snapshot;
  },

  setSyncSnapshot(userId: string, snapshot: unknown): void {
    if (!userId || activeSecureBackend.canPersistSessionCache === false) return;
    const storage = safeGetNonSecretStorage();
    if (!storage) return;
    const key = syncCacheKey(userId);
    if (snapshot === null) {
      storage.removeItem(key);
    } else {
      const envelope: OwnedSyncCacheEnvelope<unknown> = {
        ownerUserId: userId,
        snapshot,
      };
      writeNonSecretJson(key, envelope);
    }
  },

  getDrafts(userId: string): Record<string, string> {
    if (!userId || activeSecureBackend.canPersistSessionCache === false) return {};
    return readNonSecretJson<Record<string, string>>(draftsCacheKey(userId), {});
  },

  setDraft(userId: string, conversationKey: string, text: string): void {
    if (!userId || activeSecureBackend.canPersistSessionCache === false) return;
    const drafts = this.getDrafts(userId);
    if (!text.trim()) delete drafts[conversationKey];
    else drafts[conversationKey] = text;
    writeNonSecretJson(draftsCacheKey(userId), drafts);
  },

  /** An expired session is not a user request to erase keys or offline work. */
  clearSessionTokens(): void {
    activeSecureBackend.removeItem(NATIVE_TOKENS_SLOT);
    inMemoryWebSession = null;
  },

  /**
   * Completely wipes active tokens, PKCE state, and ALL user-scoped sync caches & drafts
   * on logout, account switch, or device revocation (GPT Blocker #1 & #3).
   */
  purgeAllSessionData(options?: { keepDirectKeys?: boolean }): void {
    activeSecureBackend.removeItem(NATIVE_TOKENS_SLOT);
    activeSecureBackend.removeItem(OAUTH_LEG_A_SLOT);
    inMemoryWebSession = null;

    if (!options?.keepDirectKeys) {
      localDirectKeyVault.clearAll();
    }

    if (activeSecureBackend.canPersistSessionCache === false) return;
    scrubLegacyAndSecretKeysFromLocalStorage();
    const storage = safeGetNonSecretStorage();
    if (!storage) return;
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (
          k &&
          (k.startsWith(SYNC_CACHE_PREFIX) || k.startsWith(DRAFTS_PREFIX))
        ) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) {
        storage.removeItem(k);
      }
    } catch {
      // Ignore storage errors
    }
  },
};

// Proactively scrub any legacy v1 plaintext keys on module load
scrubLegacyAndSecretKeysFromLocalStorage();
