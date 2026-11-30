import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { WsClientFrameSchema } from "@omnispark/shared";
import type { AppDeps } from "../deps.js";
import { getMeta } from "../db/migrations.js";
import { validateAccessToken } from "../auth/tokens.js";
import { hashToken } from "../lib/crypto.js";
import type { HubConnection } from "./hub.js";
import type { DeviceSessionRow, UserRow } from "../auth/rows.js";

function destroySocket(socket: Duplex, statusLine: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

export function attachWebSocket(server: HttpServer, deps: AppDeps): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      destroySocket(socket, "400 Bad Request");
      return;
    }
    if (pathname !== "/ws") {
      destroySocket(socket, "404 Not Found");
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !deps.config.allowedOrigins.has(origin)) {
      destroySocket(socket, "403 Forbidden");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, deps, origin ?? null);
    });
  });

  return () => {
    wss.close();
  };
}

function sendFrame(ws: WebSocket, frame: object): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame));
}

function failAuth(ws: WebSocket, reason: "invalid_token" | "expired" | "revoked" | "timeout", closeCode: number): void {
  sendFrame(ws, { type: "auth:error", reason });
  ws.close(closeCode, reason);
}

function handleConnection(ws: WebSocket, deps: AppDeps, origin: string | null): void {
  const AUTH_TIMEOUT_MS = deps.limits.wsAuthTimeoutMs ?? 5_000;
  const IDLE_TIMEOUT_MS = deps.limits.wsIdleTimeoutMs ?? 60_000;
  let conn: HubConnection | null = null;
  let authed = false;
  let closed = false;

  const authTimer = setTimeout(() => {
    if (!authed && !closed) failAuth(ws, "timeout", 4001);
  }, AUTH_TIMEOUT_MS);

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  function resetIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!closed) ws.close(1000, "idle");
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  }
  authTimer.unref?.();
  resetIdle();

  ws.on("message", (data: Buffer | string) => {
    resetIdle();
    let json: unknown;
    try {
      json = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
    } catch {
      ws.close(1008, "invalid frame");
      return;
    }
    const parsed = WsClientFrameSchema.safeParse(json);
    if (!parsed.success) {
      ws.close(1008, "invalid frame");
      return;
    }
    const frame = parsed.data;
    if (!authed) {
      if (frame.type !== "auth") {
        ws.close(1008, "first frame must be auth");
        return;
      }
      authenticate(ws, deps, frame, origin, (ok) => {
        authed = ok;
        conn = ok ? conn : null;
      });
      return;
    }
    if (frame.type === "ping") {
      sendFrame(ws, { type: "pong", ts: frame.ts });
    } else if (frame.type === "sync:ack") {
      if (conn) conn.lastAckCursor = frame.cursor;
    } else if (frame.type === "auth") {
      ws.close(1008, "already authenticated");
    }
  });

  ws.on("close", () => {
    closed = true;
    clearTimeout(authTimer);
    if (idleTimer) clearTimeout(idleTimer);
    if (conn) deps.hub.remove(conn);
  });

  function authenticate(
    ws2: WebSocket,
    deps2: AppDeps,
    frame: { type: "auth"; token?: string | undefined; ticket?: string | undefined },
    origin2: string | null,
    done: (ok: boolean) => void,
  ): void {
    const now = deps2.clock.now();
    let user: UserRow | null = null;
    let device: DeviceSessionRow | null = null;
    if (frame.token) {
      const result = validateAccessToken(deps2.db, deps2.clock, deps2.config, frame.token);
      if (!result.ok) {
        if (result.reason === "disabled") {
          failAuth(ws2, "revoked", 4003);
        } else {
          failAuth(ws2, result.reason === "expired" ? "expired" : result.reason === "revoked" ? "revoked" : "invalid_token", 4001);
        }
        done(false);
        return;
      }
      user = result.user;
      device = result.device;
    } else if (frame.ticket) {
      if (origin2 !== deps2.config.publicOrigin) {
        failAuth(ws2, "invalid_token", 4001);
        done(false);
        return;
      }
      const hash = hashToken(deps2.config.jwtSecret, frame.ticket);
      const claimed = deps2.db.transaction(() => {
        const row = deps2.db
          .prepare("SELECT * FROM ws_tickets WHERE ticket_hash = ?")
          .get(hash) as
          | { ticket_hash: string; device_id: string; expires_at: number; consumed_at: number | null }
          | undefined;
        if (!row) return null;
        const upd = deps2.db
          .prepare("UPDATE ws_tickets SET consumed_at = ? WHERE ticket_hash = ? AND consumed_at IS NULL")
          .run(now, hash);
        if (upd.changes !== 1) return null;
        if (row.expires_at <= now) return null;
        return row;
      })();
      if (!claimed) {
        failAuth(ws2, "invalid_token", 4001);
        done(false);
        return;
      }
      const dev = deps2.db.prepare("SELECT * FROM device_sessions WHERE id = ?").get(claimed.device_id) as
        | DeviceSessionRow
        | undefined;
      if (!dev || dev.revoked_at != null) {
        failAuth(ws2, "revoked", 4001);
        done(false);
        return;
      }
      const usr = deps2.db.prepare("SELECT * FROM users WHERE id = ?").get(dev.user_id) as
        | UserRow
        | undefined;
      if (!usr) {
        failAuth(ws2, "invalid_token", 4001);
        done(false);
        return;
      }
      if (usr.disabled_at != null) {
        failAuth(ws2, "revoked", 4003);
        done(false);
        return;
      }
      user = usr;
      device = dev;
    }
    if (!user || !device) {
      failAuth(ws2, "invalid_token", 4001);
      done(false);
      return;
    }
    const state = deps2.db
      .prepare("SELECT latest_cursor, min_valid_cursor FROM user_sync_state WHERE user_id = ?")
      .get(user.id) as { latest_cursor: number; min_valid_cursor: number } | undefined;
    conn = {
      socket: ws2,
      userId: user.id,
      deviceId: device.id,
      kind: device.kind,
      lastSeenAt: now,
      lastAckCursor: null,
    };
    deps2.hub.add(conn);
    sendFrame(ws2, {
      type: "auth:ok",
      userId: user.id,
      deviceId: device.id,
      syncEpoch: getMeta(deps2.db, "sync_epoch") ?? "",
      latestCursor: state?.latest_cursor ?? 0,
      minValidCursor: state?.min_valid_cursor ?? 0,
      serverTime: now,
    });
    done(true);
  }
}
