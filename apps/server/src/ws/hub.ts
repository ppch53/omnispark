import type { WebSocket } from "ws";

export interface HubConnection {
  socket: WebSocket;
  userId: string;
  deviceId: string;
  kind: "web" | "native";
  lastSeenAt: number;
  lastAckCursor: number | null;
}

/**
 * Registry of live WebSocket connections. Native devices allow one socket per
 * deviceId; web devices up to 8 (oldest evicted with close code 4009).
 */
export class WsHub {
  private conns = new Set<HubConnection>();

  add(conn: HubConnection): void {
    this.conns.add(conn);
    const sameDevice = [...this.conns].filter(
      (x) => x.deviceId === conn.deviceId && x !== conn,
    );
    const max = conn.kind === "native" ? 0 : 7;
    if (sameDevice.length > max) {
      const sorted = sameDevice.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      const toClose = sorted.slice(0, sameDevice.length - max);
      for (const old of toClose) {
        try {
          old.socket.close(4009, "replaced");
        } catch {
          // ignore
        }
      }
    }
  }

  remove(conn: HubConnection): void {
    this.conns.delete(conn);
  }

  send(conn: HubConnection, frame: object): void {
    if (conn.socket.readyState === conn.socket.OPEN) {
      conn.socket.send(JSON.stringify(frame));
    }
  }

  sendToUser(userId: string, frame: object): void {
    const raw = JSON.stringify(frame);
    for (const conn of this.conns) {
      if (conn.userId === userId && conn.socket.readyState === conn.socket.OPEN) {
        conn.socket.send(raw);
      }
    }
  }

  sendToAll(frame: object): void {
    const raw = JSON.stringify(frame);
    for (const conn of this.conns) {
      if (conn.socket.readyState === conn.socket.OPEN) {
        conn.socket.send(raw);
      }
    }
  }

  closeDevices(deviceIds: string[], code: number): void {
    const ids = new Set(deviceIds);
    for (const conn of this.conns) {
      if (ids.has(conn.deviceId)) {
        try {
          conn.socket.close(code, "revoked");
        } catch {
          // ignore
        }
      }
    }
  }

  closeUser(userId: string, code: number): void {
    for (const conn of this.conns) {
      if (conn.userId === userId) {
        try {
          conn.socket.close(code, "revoked");
        } catch {
          // ignore
        }
      }
    }
  }

  closeAll(code: number): void {
    for (const conn of this.conns) {
      try {
        conn.socket.close(code, "shutdown");
      } catch {
        // ignore
      }
    }
  }

  count(): number {
    return this.conns.size;
  }
}
