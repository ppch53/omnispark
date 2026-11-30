import type { CredentialWriteOperation, SecureCredentialBackend } from "./local-vault.js";

const FAILED_WRITE_RETRY_MS = 30_000;

export const NATIVE_CREDENTIAL_LIMITS = {
  maxKeyLength: 256,
  maxValueBytes: 64 * 1024,
  maxEntries: 256,
} as const;

export interface NativeCredentialTransport {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

function validateKey(key: string): void {
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(key)) {
    throw new Error("系统安全存储键名无效");
  }
}

function validateValue(value: string): void {
  if (new TextEncoder().encode(value).byteLength > NATIVE_CREDENTIAL_LIMITS.maxValueBytes) {
    throw new Error("凭据超过系统安全存储的单项大小限制");
  }
}

/** A synchronous cache backed only by native IPC, never Web Storage. */
export class NativeCredentialBackend implements SecureCredentialBackend {
  readonly isPersistentOsKeychain = true;
  private cache = new Map<string, string>();
  private revision = 0;
  private hydration: Promise<void> | null = null;
  private reloading: Promise<void> | null = null;
  private writeTail: Promise<void> = Promise.resolve();
  private latestWrite: Promise<void> = Promise.resolve();
  private writeScopes: Promise<void>[][] = [];
  private writeVersions = new Map<string, number>();
  private pendingWrites = new Map<string, number>();
  private pendingWriteListeners = new Set<(key: string) => void>();

  constructor(
    private readonly transport: NativeCredentialTransport,
    readonly writable: boolean,
  ) {}

  get canPersistSessionCache(): boolean {
    return this.writable;
  }

  hydrate(): Promise<void> {
    if (!this.hydration) {
      this.hydration = this.reload().catch((error: unknown) => {
        this.hydration = null;
        throw error;
      });
    }
    return this.hydration;
  }

  /** Coalesce selection-window reloads; never overwrite a concurrent local purge/write. */
  reload(acceptSnapshot?: (entries: ReadonlyMap<string, string>) => boolean): Promise<void> {
    if (this.reloading) return this.reloading;
    const revision = this.revision;
    const reload = (async () => {
      await this.writeTail;
      try {
        const raw = await this.transport.invoke<unknown>("secure_store_load");
        if (!raw || typeof raw !== "object" || !("entries" in raw)) throw new Error();
        const entries = raw.entries;
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error();
        const pairs = Object.entries(entries);
        if (pairs.length > NATIVE_CREDENTIAL_LIMITS.maxEntries) throw new Error();
        const next = new Map<string, string>();
        for (const [key, value] of pairs) {
          validateKey(key);
          if (typeof value !== "string") throw new Error();
          validateValue(value);
          next.set(key, value);
        }
        if (revision === this.revision) {
          // A failed durable write must not replace fresh memory credentials
          // with the consumed token still present in the OS vault.
          for (const key of this.pendingWrites.keys()) {
            const value = this.cache.get(key);
            if (value !== undefined) next.set(key, value);
          }
          if (acceptSnapshot && !acceptSnapshot(next)) throw new Error();
          this.cache = next;
        }
      } catch {
        // Native errors can contain OS details; never surface keys, values or raw errors.
        throw new Error("无法读取系统安全存储，请回到主窗口重试");
      }
    })();
    this.reloading = reload.finally(() => {
      this.reloading = null;
    });
    return this.reloading;
  }

  getItem(key: string): string | null {
    return this.cache.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (!this.writable) throw new Error("请在主窗口管理登录凭据和直连密钥");
    validateKey(key);
    validateValue(value);
    if (!this.cache.has(key) && this.cache.size >= NATIVE_CREDENTIAL_LIMITS.maxEntries) {
      throw new Error("系统安全存储已达到条目上限");
    }
    this.revision += 1;
    const version = this.revision;
    this.writeVersions.set(key, version);
    this.cache.set(key, value);
    this.clearPendingWrite(key);
    const write = this.enqueue("secure_store_set", { key, value });
    void write.then(() => {
      if (this.writeVersions.get(key) === version) this.clearPendingWrite(key);
    }, () => {
      if (this.writeVersions.get(key) !== version) return;
      this.pendingWrites.set(key, Date.now() + FAILED_WRITE_RETRY_MS);
      this.notifyPendingWrite(key);
    });
  }

  removeItem(key: string): void {
    validateKey(key);
    this.revision += 1;
    this.writeVersions.delete(key);
    this.cache.delete(key);
    this.clearPendingWrite(key);
    // A selection webview may forget its own cache on logout/revocation, but
    // must never remove the main window's persisted credentials.
    if (this.writable) this.enqueue("secure_store_remove", { key });
  }

  clearPrefix(prefix: string): void {
    validateKey(prefix);
    this.revision += 1;
    for (const key of this.writeVersions.keys()) {
      if (key.startsWith(prefix)) this.writeVersions.delete(key);
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of this.pendingWrites.keys()) {
      if (key.startsWith(prefix)) this.clearPendingWrite(key);
    }
    if (this.writable) this.enqueue("secure_store_clear_prefix", { prefix });
  }

  getPendingWriteRetryAt(key: string): number | null {
    return this.pendingWrites.get(key) ?? null;
  }

  retryPendingWrite(key: string): Promise<void> {
    const retryAt = this.pendingWrites.get(key);
    const value = this.cache.get(key);
    if (!this.writable || retryAt === undefined || retryAt > Date.now() || value === undefined) return Promise.resolve();
    return this.captureWrites(() => this.setItem(key, value)).completion;
  }

  subscribePendingWrites(listener: (key: string) => void): () => void {
    this.pendingWriteListeners.add(listener);
    return () => { this.pendingWriteListeners.delete(listener); };
  }

  private clearPendingWrite(key: string): void {
    if (this.pendingWrites.delete(key)) this.notifyPendingWrite(key);
  }

  private notifyPendingWrite(key: string): void {
    for (const listener of this.pendingWriteListeners) {
      try { listener(key); } catch { /* An observer cannot change the write result. */ }
    }
  }

  private enqueue(command: string, payload: Record<string, string>): Promise<void> {
    const write = this.writeTail.then(async () => {
      try {
        await this.transport.invoke(command, { payload });
      } catch {
        throw new Error("系统安全存储写入失败，请在主窗口重试");
      }
    });
    this.latestWrite = write;
    for (const scope of this.writeScopes) scope.push(write);
    // Failed operations cannot poison later operations in the serialized queue.
    this.writeTail = write.catch(() => undefined);
    return write;
  }

  captureWrites<T>(operation: () => T): CredentialWriteOperation<T> {
    const writes: Promise<void>[] = [];
    this.writeScopes.push(writes);
    try {
      const value = operation();
      const completion = Promise.allSettled(writes).then((results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      });
      void completion.catch(() => undefined);
      return { value, completion };
    } finally {
      this.writeScopes.pop();
    }
  }

  /** Compatibility for immediate single-write callers; no historical failures. */
  flush(): Promise<void> {
    return this.latestWrite;
  }
}
