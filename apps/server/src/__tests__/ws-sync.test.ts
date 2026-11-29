import { describe, expect, it, afterEach } from "vitest";
import { WebSocket } from "ws";
import { SELECTION_TTL_MS, WsServerFrameSchema } from "@omnispark/shared";
import { createTestHarness, type TestHarness } from "./harness.js";
import { getMeta } from "../db/migrations.js";

let keyCounter = 0;

interface Client {
  ws: WebSocket;
  frames: Record<string, unknown>[];
  waitFrame(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
  closed: Promise<{ code: number }>;
}

function openClient(port: number): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const frames: Record<string, unknown>[] = [];
  const waiters: { type: string; resolve: (f: Record<string, unknown>) => void }[] = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    const idx = waiters.findIndex((w) => w.type === frame.type);
    if (idx >= 0) waiters.splice(idx, 1)[0]!.resolve(frame);
    else frames.push(frame);
  });
  const closed = new Promise<{ code: number }>((resolve) => ws.on("close", (code) => resolve({ code })));
  return {
    ws,
    frames,
    closed,
    waitFrame: (type, timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        const existing = frames.findIndex((f) => f.type === type);
        if (existing >= 0) return resolve(frames.splice(existing, 1)[0]!);
        const waiter = {
          type,
          resolve: (f: Record<string, unknown>) => {
            clearTimeout(timeout);
            resolve(f);
          },
        };
        const timeout = setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`no ${type} frame`));
        }, timeoutMs);
        waiters.push(waiter);
      }),
    close: () => ws.close(),
  };
}

async function authedClient(port: number, token: string): Promise<Client> {
  const client = openClient(port);
  client.ws.on("open", () => client.ws.send(JSON.stringify({ type: "auth", token })));
  await client.waitFrame("auth:ok");
  return client;
}

function epoch(h: TestHarness): string {
  return getMeta(h.db, "sync_epoch")!;
}

function latestCursor(h: TestHarness, userId: string): number {
  return (h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(userId) as {
    latest_cursor: number;
  }).latest_cursor;
}

async function pushRaw(
  h: TestHarness,
  token: string,
  userId: string,
  patch: { conversations?: Record<string, unknown>[]; messages?: Record<string, unknown>[] },
) {
  const body = {
    syncEpoch: epoch(h),
    lastSyncedCursor: latestCursor(h, userId),
    idempotencyKey: `ws-test-key-${++keyCounter}`,
    conversations: patch.conversations ?? [],
    messages: patch.messages ?? [],
    preferences: null,
  };
  return h.request("POST", "/api/sync/push", { body, token });
}

describe("ws sync broadcast", () => {
  let server: { port: number; close(): Promise<void> } | null = null;
  afterEach(async () => {
    if (server) await server.close();
    server = null;
  });

  it("push broadcasts sync:delta to all of the user's sockets with contiguous fromCursor; other users get nothing", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    const admin2 = await h.loginNative(); // second device, same user? no — same user: bootstrap admin logs in twice
    const member = await h.createMember(null);
    const memberLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const memberToken = ((await memberLogin.json()) as { accessToken: string }).accessToken;

    const sock1 = await authedClient(server.port, admin.accessToken);
    const sock2 = await authedClient(server.port, admin2.accessToken);
    const memberSock = await authedClient(server.port, memberToken);

    const cursorBefore = latestCursor(h, admin.userId);
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "bc1", baseVersion: null, title: "bcast", updatedAt: 1_000_000 }],
    });

    for (const sock of [sock1, sock2]) {
      const frame = await sock.waitFrame("sync:delta");
      expect(WsServerFrameSchema.safeParse(frame).success).toBe(true);
      expect(frame.fromCursor).toBe(cursorBefore);
      expect(frame.cursor).toBe(cursorBefore + 1);
      const convs = frame.conversations as { id: string; title: string }[];
      expect(convs.map((c) => c.id)).toEqual(["bc1"]);
    }
    // member receives nothing
    await expect(memberSock.waitFrame("sync:delta", 400)).rejects.toThrow();
    sock1.close();
    sock2.close();
    memberSock.close();
  });

  it("contiguous fromCursor across consecutive pushes", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    const sock = await authedClient(server.port, admin.accessToken);
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "s1", baseVersion: null, updatedAt: 1_000_000 }],
    });
    const f1 = await sock.waitFrame("sync:delta");
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "s2", baseVersion: null, updatedAt: 1_000_000 }],
    });
    const f2 = await sock.waitFrame("sync:delta");
    expect(f2.fromCursor).toBe(f1.cursor);
    sock.close();
  });

  it("large delta → sync:hint instead", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    const sock = await authedClient(server.port, admin.accessToken);
    // create a conversation first, then a huge message that blows past 256 KiB serialized
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "big-conv", baseVersion: null, updatedAt: 1_000_000 }],
    });
    const bigContent = "x".repeat(262000);
    const res = await pushRaw(h, admin.accessToken, admin.userId, {
      messages: [
        {
          id: "big-msg",
          conversationId: "big-conv",
          baseVersion: null,
          role: "user",
          contentMarkdown: bigContent,
          createdAt: 1_000_000,
          updatedAt: 1_000_000,
        },
      ],
    });
    expect(res.status).toBe(200);
    const hint = await sock.waitFrame("sync:hint");
    expect(WsServerFrameSchema.safeParse(hint).success).toBe(true);
    expect(hint.latestCursor).toBe(latestCursor(h, admin.userId));
    // no sync:delta for the big message
    const deltaFrames = sock.frames.filter((f) => f.type === "sync:delta");
    expect(deltaFrames.length).toBe(1); // only the conversation one
    sock.close();
  });

  it("CJK-heavy delta just under 256K chars still exceeds byte budget → sync:hint", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    const sock = await authedClient(server.port, admin.accessToken);
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "cjk-conv", baseVersion: null, updatedAt: 1_000_000 }],
    });
    // 90k CJK chars ≈ 270 KiB UTF-8 but only 90k UTF-16 units — byte accounting must trigger hint
    const cjkContent = "漢".repeat(90_000);
    const res = await pushRaw(h, admin.accessToken, admin.userId, {
      messages: [
        {
          id: "cjk-msg",
          conversationId: "cjk-conv",
          baseVersion: null,
          role: "user",
          contentMarkdown: cjkContent,
          createdAt: 1_000_000,
          updatedAt: 1_000_000,
        },
      ],
    });
    expect(res.status).toBe(200);
    const hint = await sock.waitFrame("sync:hint");
    expect(WsServerFrameSchema.safeParse(hint).success).toBe(true);
    sock.close();
  });

  it("idempotent replay does not broadcast", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    const body = {
      syncEpoch: epoch(h),
      lastSyncedCursor: 0,
      idempotencyKey: "replay-no-broadcast-key",
      conversations: [{ id: "rbc", baseVersion: null, updatedAt: 1_000_000 }],
      messages: [],
      preferences: null,
    };
    await h.request("POST", "/api/sync/push", { body, token: admin.accessToken });
    const sock = await authedClient(server.port, admin.accessToken);
    // replay exactly the same body
    const replay = await h.request("POST", "/api/sync/push", { body, token: admin.accessToken });
    expect(replay.status).toBe(200);
    await expect(sock.waitFrame("sync:delta", 400)).rejects.toThrow();
    sock.close();
  });

  it("cleanup job broadcasts tombstone deltas", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "selx", baseVersion: null, createType: "selection", updatedAt: 1_000_000 }],
    });
    const sock = await authedClient(server.port, admin.accessToken);
    await sock.waitFrame("sync:delta", 100).catch(() => {}); // drain nothing
    const cursorBeforeCleanup = latestCursor(h, admin.userId);
    h.clock.advance(SELECTION_TTL_MS + 1);
    await h.serverApp.jobs.runExpiryCleanup();
    const frame = await sock.waitFrame("sync:delta");
    expect(WsServerFrameSchema.safeParse(frame).success).toBe(true);
    expect(frame.fromCursor).toBe(cursorBeforeCleanup);
    expect((frame.cursor as number) > (frame.fromCursor as number)).toBe(true);
    const convs = frame.conversations as { id: string; purgedAt: number | null }[];
    expect(convs.length).toBe(1);
    expect(convs[0]!.id).toBe("selx");
    expect(convs[0]!.purgedAt).not.toBeNull();
    sock.close();
  });

  it("promote broadcasts delta", async () => {
    const h = createTestHarness();
    server = await h.startServer();
    const admin = await h.loginNative();
    await pushRaw(h, admin.accessToken, admin.userId, {
      conversations: [{ id: "selp", baseVersion: null, createType: "selection", updatedAt: 1_000_000 }],
    });
    const sock = await authedClient(server.port, admin.accessToken);
    await sock.waitFrame("sync:delta", 100).catch(() => {});
    await h.request("POST", "/api/selections/selp/promote", { token: admin.accessToken, body: {} });
    const frame = await sock.waitFrame("sync:delta");
    const convs = frame.conversations as { id: string; type: string }[];
    expect(convs[0]!.type).toBe("chat");
    sock.close();
  });
});
