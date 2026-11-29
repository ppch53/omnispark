import { describe, expect, it, afterEach } from "vitest";
import { WebSocket } from "ws";
import { createTestHarness, type TestHarness } from "./harness.js";
import { WsServerFrameSchema } from "@omnispark/shared";

interface WsClient {
  ws: WebSocket;
  frames: Record<string, unknown>[];
  closed: Promise<{ code: number }>;
  firstFrame(): Promise<Record<string, unknown>>;
  waitFrame(type: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}

function connect(
  port: number,
  opts: { origin?: string } = {},
): WsClient {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: opts.origin ? { origin: opts.origin } : undefined,
  });
  const frames: Record<string, unknown>[] = [];
  const waiters: { type: string; resolve: (f: Record<string, unknown>) => void }[] = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    const idx = waiters.findIndex((w) => w.type === frame.type);
    if (idx >= 0) {
      waiters.splice(idx, 1)[0]!.resolve(frame);
    } else {
      frames.push(frame);
    }
  });
  const closed = new Promise<{ code: number }>((resolve) => {
    ws.on("close", (code) => resolve({ code }));
  });
  return {
    ws,
    frames,
    closed,
    firstFrame: () =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("no frame received")), 3000);
        ws.once("message", (data) => {
          clearTimeout(timeout);
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
        });
      }),
    waitFrame: (type, timeoutMs = 3000) =>
      new Promise((resolve, reject) => {
        const existing = frames.findIndex((f) => f.type === type);
        if (existing >= 0) {
          resolve(frames.splice(existing, 1)[0]!);
          return;
        }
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

function expectValidFrame(frame: Record<string, unknown>): void {
  const r = WsServerFrameSchema.safeParse(frame);
  expect(r.success, JSON.stringify(frame)).toBe(true);
}

describe("websocket server", () => {
  let server: { port: number; close(): Promise<void> } | null = null;
  let h: TestHarness | null = null;
  afterEach(async () => {
    if (server) await server.close();
    server = null;
    h = null;
  });

  async function setup() {
    h = createTestHarness();
    server = await h.startServer();
    return { h, server };
  }

  it("auth timeout closes with 4001 after auth:error timeout", async () => {
    const { server: s } = await setup();
    const client = connect(s.port);
    const frame = await client.waitFrame("auth:error", 3000);
    expectValidFrame(frame);
    expect(frame.reason).toBe("timeout");
    const { code } = await client.closed;
    expect(code).toBe(4001);
  });

  it("token auth succeeds with auth:ok fields per schema", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => {
      client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken }));
    });
    const frame = await client.waitFrame("auth:ok");
    expectValidFrame(frame);
    expect(frame.userId).toBe(sess.userId);
    expect(frame.deviceId).toBe(sess.deviceId);
    expect(typeof frame.syncEpoch).toBe("string");
    expect(frame.latestCursor).toBe(0);
    expect(frame.minValidCursor).toBe(0);
    client.close();
  });

  it("invalid token → auth:error invalid_token + 4001", async () => {
    const { server: s } = await setup();
    const client = connect(s.port);
    client.ws.on("open", () => {
      client.ws.send(JSON.stringify({ type: "auth", token: "osa_bogus000000000000000000000000000000000000" }));
    });
    const frame = await client.waitFrame("auth:error");
    expect(frame.reason).toBe("invalid_token");
    const { code } = await client.closed;
    expect(code).toBe(4001);
  });

  it("ticket auth: single use + origin must be PUBLIC_ORIGIN", async () => {
    const { server: s, h: hh } = await setup();
    const web = await hh.loginWeb();
    const ticketRes = await hh.request("POST", "/api/auth/ws-ticket", {
      cookies: web.cookies,
      csrfToken: web.csrfToken,
      origin: "https://app.test",
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // wrong origin rejected
    const bad = connect(s.port, { origin: "https://app.test.evil" });
    bad.ws.on("error", () => {});
    const badClosed = await bad.closed;
    expect(badClosed.code).toBe(1006); // handshake destroyed before upgrade

    // ticket auth with correct origin succeeds
    const good = connect(s.port, { origin: "https://app.test" });
    good.ws.on("open", () => {
      good.ws.send(JSON.stringify({ type: "auth", ticket }));
    });
    const okFrame = await good.waitFrame("auth:ok");
    expectValidFrame(okFrame);
    good.close();
    await good.closed;

    // second use of same ticket fails
    const reuse = connect(s.port, { origin: "https://app.test" });
    reuse.ws.on("open", () => {
      reuse.ws.send(JSON.stringify({ type: "auth", ticket }));
    });
    const errFrame = await reuse.waitFrame("auth:error");
    expect(errFrame.reason).toBe("invalid_token");
    expect((await reuse.closed).code).toBe(4001);

    // ticket auth without origin header rejected
    const web2 = await hh.loginWeb();
    const t2 = await hh.request("POST", "/api/auth/ws-ticket", {
      cookies: web2.cookies,
      csrfToken: web2.csrfToken,
      origin: "https://app.test",
    });
    const { ticket: ticket2 } = (await t2.json()) as { ticket: string };
    const noOrigin = connect(s.port);
    noOrigin.ws.on("open", () => {
      noOrigin.ws.send(JSON.stringify({ type: "auth", ticket: ticket2 }));
    });
    const err2 = await noOrigin.waitFrame("auth:error");
    expect(err2.reason).toBe("invalid_token");
  });

  it("ping → pong", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => {
      client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken }));
    });
    await client.waitFrame("auth:ok");
    client.ws.send(JSON.stringify({ type: "ping", ts: 12345 }));
    const pong = await client.waitFrame("pong");
    expect(pong.ts).toBe(12345);
    client.close();
  });

  it("idle connection closed with 1000 after idle timeout", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => {
      client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken }));
    });
    await client.waitFrame("auth:ok");
    // wsIdleTimeoutMs is 600ms in the harness; stay silent
    const { code } = await client.closed;
    expect(code).toBe(1000);
  });

  it("native replacement: second socket for same device closes first with 4009", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const first = connect(s.port);
    first.ws.on("open", () => first.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken })));
    await first.waitFrame("auth:ok");
    const second = connect(s.port);
    second.ws.on("open", () => second.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken })));
    await second.waitFrame("auth:ok");
    const { code } = await first.closed;
    expect(code).toBe(4009);
    second.close();
  });

  it("revocation closes socket with 4003", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const other = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken })));
    await client.waitFrame("auth:ok");
    await hh.request("DELETE", `/api/auth/devices/${sess.deviceId}`, { token: other.accessToken });
    const { code } = await client.closed;
    expect(code).toBe(4003);
  });

  it("admin disable closes user sockets with 4003 and aborts streams", async () => {
    const { server: s, h: hh } = await setup();
    const member = await hh.createMember(null);
    const loginRes = await hh.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const { accessToken, deviceId } = (await loginRes.json()) as { accessToken: string; deviceId: string };
    const client = connect(s.port);
    client.ws.on("open", () => client.ws.send(JSON.stringify({ type: "auth", token: accessToken })));
    await client.waitFrame("auth:ok");
    const streamHandle = hh.deps.streams.register({ userId: member.userId, deviceId });
    const admin = await hh.loginNative();
    await hh.request("POST", `/api/admin/users/${member.userId}/disable`, { token: admin.accessToken });
    const { code } = await client.closed;
    expect(code).toBe(4003);
    expect(streamHandle.signal.aborted).toBe(true);
  });

  it("disallowed origin rejected at handshake", async () => {
    const { server: s } = await setup();
    const client = connect(s.port, { origin: "https://evil.example" });
    client.ws.on("error", () => {});
    const { code } = await client.closed;
    expect(code).toBe(1006);
  });

  it("non-/ws upgrade path destroyed", async () => {
    const { server: s } = await setup();
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/other`);
    ws.on("error", () => {});
    const closed = await new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    expect(closed).toBe(1006);
  });

  it("invalid frames closed with 1008", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken })));
    await client.waitFrame("auth:ok");
    client.ws.send(JSON.stringify({ type: "bogus" }));
    const { code } = await client.closed;
    expect(code).toBe(1008);
  });

  it("hub counts connections and sendToUser delivers", async () => {
    const { server: s, h: hh } = await setup();
    const sess = await hh.loginNative();
    const client = connect(s.port);
    client.ws.on("open", () => client.ws.send(JSON.stringify({ type: "auth", token: sess.accessToken })));
    await client.waitFrame("auth:ok");
    expect(hh.deps.hub.count()).toBe(1);
    hh.deps.hub.sendToUser(sess.userId, { type: "providers:changed" });
    const frame = await client.waitFrame("providers:changed");
    expectValidFrame(frame);
    hh.deps.hub.sendToUser("nobody", { type: "providers:changed" });
    client.close();
    await client.closed;
    await expect.poll(() => hh.deps.hub.count(), { timeout: 2000 }).toBe(0);
  });
});
