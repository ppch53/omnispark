import type { AuthTokenResponse, Platform, WebSessionResponse } from "@omnispark/shared";

const DIRECT_KEYS_STORAGE_KEY = "omnispark.local_direct_keys.v1";
const OAUTH_LEG_A_STORAGE_KEY = "omnispark.oauth_leg_a.v1";
const NATIVE_TOKENS_STORAGE_KEY = "omnispark.native_tokens.v1";
const WEB_SESSION_STORAGE_KEY = "omnispark.web_session.v1";
const SYNC_CACHE_STORAGE_KEY = "omnispark.sync_cache.v1";
const DRAFTS_STORAGE_KEY = "omnispark.composer_drafts.v1";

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

function safeGetStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readJson<T>(key: string, fallback: T): T {
  const storage = safeGetStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  const storage = safeGetStorage();
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors cleanly
  }
}

/**
 * Local-only vault for `routeMode === 'direct'` provider API keys (CONTRACT §1.2 & §3.1).
 * Keys stored here NEVER leave the client to the OmniSpark backend.
 */
export const localDirectKeyVault = {
  getKey(userId: string, providerId: string): string | null {
    const map = readJson<Record<string, string>>(DIRECT_KEYS_STORAGE_KEY, {});
    return map[`${userId}:${providerId}`] ?? null;
  },

  setKey(userId: string, providerId: string, apiKey: string): void {
    const trimmed = apiKey.trim();
    const map = readJson<Record<string, string>>(DIRECT_KEYS_STORAGE_KEY, {});
    if (!trimmed) {
      delete map[`${userId}:${providerId}`];
    } else {
      map[`${userId}:${providerId}`] = trimmed;
    }
    writeJson(DIRECT_KEYS_STORAGE_KEY, map);
  },

  removeKey(userId: string, providerId: string): void {
    const map = readJson<Record<string, string>>(DIRECT_KEYS_STORAGE_KEY, {});
    delete map[`${userId}:${providerId}`];
    writeJson(DIRECT_KEYS_STORAGE_KEY, map);
  },

  hasKey(userId: string, providerId: string): boolean {
    return Boolean(this.getKey(userId, providerId));
  },

  getKeyHint(userId: string, providerId: string): string | null {
    const k = this.getKey(userId, providerId);
    if (!k) return null;
    if (k.length <= 8) return "••••";
    return `${k.slice(0, 4)}…${k.slice(-4)}`;
  },
};

/**
 * Leg A OAuth PKCE state (10-minute strict TTL, single consumption).
 */
export const legAOAuthVault = {
  save(entry: Omit<PendingLegAOAuthState, "createdAt" | "expiresAt">): PendingLegAOAuthState {
    const now = Date.now();
    const record: PendingLegAOAuthState = {
      ...entry,
      createdAt: now,
      expiresAt: now + LEG_A_TTL_MS,
    };
    writeJson(OAUTH_LEG_A_STORAGE_KEY, record);
    return record;
  },

  consumeMatching(state: string): PendingLegAOAuthState | null {
    const storage = safeGetStorage();
    const record = readJson<PendingLegAOAuthState | null>(OAUTH_LEG_A_STORAGE_KEY, null);
    storage?.removeItem(OAUTH_LEG_A_STORAGE_KEY);
    if (!record) return null;
    if (Date.now() > record.expiresAt) return null;
    if (record.state !== state) return null;
    return record;
  },

  clear(): void {
    safeGetStorage()?.removeItem(OAUTH_LEG_A_STORAGE_KEY);
  },
};

/**
 * Generates S256 PKCE verifier & challenge using Web Crypto API.
 */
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
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export const sessionStorageVault = {
  getNativeTokens(): AuthTokenResponse | null {
    return readJson<AuthTokenResponse | null>(NATIVE_TOKENS_STORAGE_KEY, null);
  },
  setNativeTokens(tokens: AuthTokenResponse | null): void {
    const storage = safeGetStorage();
    if (!storage) return;
    if (!tokens) storage.removeItem(NATIVE_TOKENS_STORAGE_KEY);
    else writeJson(NATIVE_TOKENS_STORAGE_KEY, tokens);
  },

  getWebSession(): WebSessionResponse | null {
    return readJson<WebSessionResponse | null>(WEB_SESSION_STORAGE_KEY, null);
  },
  setWebSession(session: WebSessionResponse | null): void {
    const storage = safeGetStorage();
    if (!storage) return;
    if (!session) storage.removeItem(WEB_SESSION_STORAGE_KEY);
    else writeJson(WEB_SESSION_STORAGE_KEY, session);
  },

  getSyncSnapshot<T>(): T | null {
    return readJson<T | null>(SYNC_CACHE_STORAGE_KEY, null);
  },
  setSyncSnapshot(snapshot: unknown): void {
    const storage = safeGetStorage();
    if (!storage) return;
    if (snapshot === null) storage.removeItem(SYNC_CACHE_STORAGE_KEY);
    else writeJson(SYNC_CACHE_STORAGE_KEY, snapshot);
  },

  getDrafts(): Record<string, string> {
    return readJson<Record<string, string>>(DRAFTS_STORAGE_KEY, {});
  },
  setDraft(conversationKey: string, text: string): void {
    const drafts = this.getDrafts();
    if (!text.trim()) delete drafts[conversationKey];
    else drafts[conversationKey] = text;
    writeJson(DRAFTS_STORAGE_KEY, drafts);
  },

  /**
   * Completely wipes local session tokens, sync cache, offline push queue, PKCE state, and unsent drafts
   * on logout, account switch, or device revocation (Handoff §4.1).
   */
  purgeAllSessionData(): void {
    const storage = safeGetStorage();
    if (!storage) return;
    storage.removeItem(NATIVE_TOKENS_STORAGE_KEY);
    storage.removeItem(WEB_SESSION_STORAGE_KEY);
    storage.removeItem(SYNC_CACHE_STORAGE_KEY);
    storage.removeItem(DRAFTS_STORAGE_KEY);
    storage.removeItem(OAUTH_LEG_A_STORAGE_KEY);
  },
};
