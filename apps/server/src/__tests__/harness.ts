import { vi } from "vitest";
import type { AppDeps } from "../deps.js";
import { FakeClock, type Clock } from "../clock.js";
import { openDatabase, type Db } from "../db/database.js";
import { migrate } from "../db/migrations.js";
import { loadConfig, type AppConfig } from "../config.js";
import { createLogger } from "../lib/logger.js";
import { StreamRegistry } from "../streams.js";
import { createRateLimiter } from "../lib/ratelimit.js";
import { WsHub } from "../ws/hub.js";
import { bootstrapAdmin } from "../auth/bootstrap.js";
import { createServerApp, type ServerApp } from "../app.js";
import { SSE_STREAM_LIMITS } from "@omnispark/shared";
import type { OutboundClient } from "../deps.js";
import { createWorkerExtractor } from "../attachments/extractor.js";
import { serve } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";

export const TEST_ENV = {
  PUBLIC_ORIGIN: "https://app.test",
  SERVER_ENCRYPTION_KEY: "a".repeat(64),
  JWT_SECRET: "test-jwt-secret-at-least-32-chars-long",
  ACCESS_KEY_PEPPER: "test-access-key-pepper-32-chars!!",
  BOOTSTRAP_ADMIN_EMAIL: "admin@test.dev",
  BOOTSTRAP_ADMIN_ACCESS_KEY: "test-bootstrap-admin-key-32chars!",
  GITHUB_CLIENT_ID: "gh-client-id",
  GITHUB_CLIENT_SECRET: "gh-client-secret",
  GOOGLE_CLIENT_ID: "gg-client-id",
  GOOGLE_CLIENT_SECRET: "gg-client-secret",
  COOKIE_SECURE: "true",
};

export interface FixedFetchStub {
  handler: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => { status: number; json: unknown } | { status: number; json: unknown }[];
  calls: { url: string; method: string; body?: string; headers: Record<string, string> }[];
}

export function createFixedFetchStub(
  handler: FixedFetchStub["handler"] = () => ({ status: 500, json: {} }),
): { stub: typeof fetch; state: FixedFetchStub } {
  const state: FixedFetchStub = { handler, calls: [] };
  const stub = (async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? init.body : undefined;
    state.calls.push({ url: u, method, body, headers });
    const out = state.handler(u, { method, headers, body });
    const r = Array.isArray(out) ? out.shift()! : out;
    return new Response(JSON.stringify(r.json), {
      status: r.status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { stub, state };
}

function nullOutbound(): OutboundClient {
  return {
    async request() {
      throw new Error("outbound not configured in tests");
    },
    async readBody() {
      throw new Error("outbound not configured in tests");
    },
  };
}

export interface TestHarness {
  deps: AppDeps;
  config: AppConfig;
  db: Db;
  clock: FakeClock;
  logLines: string[];
  serverApp: ServerApp;
  fixedFetch: FixedFetchStub;
  request(
    method: string,
    path: string,
    opts?: {
      body?: unknown;
      token?: string;
      cookies?: Record<string, string>;
      csrfToken?: string;
      origin?: string;
      headers?: Record<string, string>;
    },
  ): Promise<Response>;
  rawRequest(method: string, path: string, rawBody: string, headers?: Record<string, string>): Promise<Response>;
  loginKey(platform: string, key?: string, opts?: { deviceName?: string }): Promise<Response>;
  loginNative(key?: string): Promise<{ accessToken: string; refreshToken: string; deviceId: string; userId: string }>;
  loginWeb(key?: string): Promise<{ cookies: Record<string, string>; csrfToken: string; deviceId: string; userId: string }>;
  createMember(email: string | null): Promise<{ userId: string; accessKey: string }>;
  startServer(): Promise<{ port: number; close(): Promise<void> }>;
}

function parseSetCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const headers = res.headers.getSetCookie?.() ?? [];
  for (const h of headers) {
    const first = h.split(";")[0]!;
    const eq = first.indexOf("=");
    if (eq > 0) out[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return out;
}

export function createTestHarness(overrides: {
  env?: Record<string, string>;
  fixedFetchHandler?: FixedFetchStub["handler"];
  outbound?: OutboundClient;
  objectStore?: import("../deps.js").AppDeps["objectStore"];
  sseLimits?: Partial<import("../deps.js").AppDeps["limits"]["sse"]>;
  ssePingMs?: number;
  searchLimits?: Partial<import("../deps.js").SearchLimits>;
  fixedFetch?: typeof fetch;
} = {}): TestHarness {
  const clock = new FakeClock();
  const db = openDatabase(":memory:");
  migrate(db);
  const config = loadConfig({ ...TEST_ENV, ...overrides.env });
  const logLines: string[] = [];
  const logger = createLogger("debug", (l) => logLines.push(l));
  bootstrapAdmin(db, clock, config);
  const { stub: fixedFetchStub, state: fixedFetchState } = createFixedFetchStub(
    overrides.fixedFetchHandler,
  );
  const fixedFetch = overrides.fixedFetch ?? fixedFetchStub;
  const deps: AppDeps = {
    config,
    db,
    clock: clock as Clock,
    logger,
    objectStore: overrides.objectStore ?? null,
    outbound: overrides.outbound ?? nullOutbound(),
    fixedFetch,
    hub: new WsHub(),
    streams: new StreamRegistry(),
    limiter: createRateLimiter(clock),
    limits: {
      sse: {
        MAX_EVENT_BYTES: SSE_STREAM_LIMITS.MAX_EVENT_BYTES,
        MAX_TOTAL_BYTES: SSE_STREAM_LIMITS.MAX_TOTAL_BYTES,
        IDLE_TIMEOUT_MS: SSE_STREAM_LIMITS.IDLE_TIMEOUT_MS,
        MAX_DURATION_MS: SSE_STREAM_LIMITS.MAX_DURATION_MS,
        ...overrides.sseLimits,
      },
      ssePingMs: overrides.ssePingMs ?? 15_000,
      wsAuthTimeoutMs: 400,
      wsIdleTimeoutMs: 600,
      search: overrides.searchLimits,
    },
    extractor: createWorkerExtractor(),
  };
  const serverApp = createServerApp(deps);

  async function request(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      token?: string;
      cookies?: Record<string, string>;
      csrfToken?: string;
      origin?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.origin) headers.origin = opts.origin;
    if (opts.cookies) {
      headers.cookie = Object.entries(opts.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
    }
    if (opts.csrfToken) headers["x-csrf-token"] = opts.csrfToken;
    return serverApp.app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  }

  async function rawRequest(method: string, path: string, rawBody: string, headers: Record<string, string> = {}) {
    return serverApp.app.request(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: rawBody,
    });
  }

  async function loginKey(platform: string, key = TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY, opts: { deviceName?: string } = {}) {
    return request("POST", "/api/auth/key/login", {
      body: { accessKey: key, deviceName: opts.deviceName ?? "test-device", platform },
      origin: platform === "web" ? config.publicOrigin : undefined,
    });
  }

  async function loginNative(key = TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY) {
    const res = await loginKey("android", key);
    if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
    const body = (await res.json()) as {
      accessToken: string;
      refreshToken: string;
      deviceId: string;
      user: { id: string };
    };
    return {
      accessToken: body.accessToken,
      refreshToken: body.refreshToken,
      deviceId: body.deviceId,
      userId: body.user.id,
    };
  }

  async function loginWeb(key = TEST_ENV.BOOTSTRAP_ADMIN_ACCESS_KEY) {
    const res = await loginKey("web", key);
    if (res.status !== 200) throw new Error(`web login failed: ${res.status}`);
    const body = (await res.json()) as { deviceId: string; user: { id: string } };
    const cookies = parseSetCookies(res);
    return { cookies, csrfToken: cookies.os_csrf ?? "", deviceId: body.deviceId, userId: body.user.id };
  }

  async function createMember(email: string | null) {
    const admin = await loginNative();
    const res = await request("POST", "/api/admin/members", {
      body: { displayName: "member", email },
      token: admin.accessToken,
    });
    if (res.status !== 201) throw new Error(`createMember failed: ${res.status}`);
    const body = (await res.json()) as { user: { id: string }; accessKeyOnce: string };
    return { userId: body.user.id, accessKey: body.accessKeyOnce };
  }

  async function startServer() {
    const server = serve({ fetch: serverApp.app.fetch, port: 0, hostname: "127.0.0.1" });
    serverApp.attachWebSocket(server as unknown as HttpServer);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    return {
      port,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    };
  }

  return {
    deps,
    config,
    db,
    clock,
    logLines,
    serverApp,
    fixedFetch: fixedFetchState,
    request,
    rawRequest,
    loginKey,
    loginNative,
    loginWeb,
    createMember,
    startServer,
  };
}

export { vi };
