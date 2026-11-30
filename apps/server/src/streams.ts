export interface StreamHandle {
  signal: AbortSignal;
  release(): void;
}

interface Entry {
  userId: string;
  deviceId: string;
  controller: AbortController;
}

/** Tracks in-flight upstream streams so revocation can abort them. */
export class StreamRegistry {
  private entries = new Set<Entry>();

  register(opts: { userId: string; deviceId: string }): StreamHandle {
    const entry: Entry = {
      userId: opts.userId,
      deviceId: opts.deviceId,
      controller: new AbortController(),
    };
    this.entries.add(entry);
    return {
      signal: entry.controller.signal,
      release: () => {
        this.entries.delete(entry);
      },
    };
  }

  abortDevices(deviceIds: string[]): void {
    const ids = new Set(deviceIds);
    for (const e of this.entries) {
      if (ids.has(e.deviceId)) e.controller.abort("revoked");
    }
  }

  abortUser(userId: string): void {
    for (const e of this.entries) {
      if (e.userId === userId) e.controller.abort("revoked");
    }
  }

  abortAll(): void {
    for (const e of this.entries) e.controller.abort("shutdown");
  }

  count(): number {
    return this.entries.size;
  }
}
