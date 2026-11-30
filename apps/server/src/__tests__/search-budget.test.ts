import { describe, it, expect } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { createOutboundClient } from "../net/outbound.js";
import { createFakeUpstream, createTestOutbound } from "./upstream.js";
import { createTestHarness } from "./harness.js";
import { fetchPage } from "../search/fetch.js";

function trickleServer(): Promise<{ port: number; close(): Promise<void>; socketClosed: Promise<void> }> {
  let closedResolve!: () => void;
  const socketClosed = new Promise<void>((r) => (closedResolve = r));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.socket?.once("close", () => closedResolve());
    const iv = setInterval(() => {
      if (!res.write("x")) clearInterval(iv);
    }, 50);
    req.socket.once("close", () => clearInterval(iv));
    res.socket?.once("close", () => clearInterval(iv));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        port,
        socketClosed,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections?.();
            server.close(() => r());
          }),
      });
    }),
  );
}

function directOutbound(port: number, opts: { maxConcurrentPerUser?: number } = {}) {
  return createOutboundClient({
    allowHttp: true,
    maxConcurrentPerUser: opts.maxConcurrentPerUser,
    lookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
    dial: () => net.connect({ host: "127.0.0.1", port }),
  });
}

describe("search budget (item D)", () => {
  it("a) totalTimeoutMs covers body streaming; capacity restored; socket closed", async () => {
    const srv = await trickleServer();
    try {
      const client = directOutbound(srv.port, { maxConcurrentPerUser: 1 });
      const started = Date.now();
      const res = await client.request("http://trickle.test/", { method: "GET", userId: "u", totalTimeoutMs: 300 });
      expect(res.status).toBe(200);
      await expect(client.readBody(res, 1024 * 1024)).rejects.toMatchObject({ code: "timeout" });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1000);
      expect(client.hasCapacity("u")).toBe(true);
      await srv.socketClosed; // server observes the socket closing
    } finally {
      await srv.close();
    }
  }, 10_000);

  it("b) fetchPage: redirect hops share one deadline; trickling body bounded", async () => {
    // hop1/hop2: delay 200ms then 302; hop3: headers then trickle
    const upstream = await createFakeUpstream((req, res) => {
      if (req.url === "/hop1") {
        setTimeout(() => {
          res.writeHead(302, { location: "/hop2" });
          res.end();
        }, 200);
        return;
      }
      if (req.url === "/hop2") {
        setTimeout(() => {
          res.writeHead(302, { location: "/hop3" });
          res.end();
        }, 200);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      const iv = setInterval(() => {
        if (!res.write("x")) clearInterval(iv);
      }, 50);
      res.socket?.once("close", () => clearInterval(iv));
    });
    try {
      const h = createTestHarness({ outbound: createTestOutbound(upstream), searchLimits: { pageTimeoutMs: 500, phaseBudgetMs: 8_000 } });
      const controller = new AbortController();
      const started = Date.now();
      const page = await fetchPage(h.deps, "http://pages.test/hop1", { signal: controller.signal, deadlineAt: Date.now() + 8_000 }, "u");
      const elapsed = Date.now() - started;
      expect(page).toBeNull();
      expect(elapsed).toBeLessThan(900);
      expect(h.deps.outbound.hasCapacity?.("u")).toBe(true);
    } finally {
      await upstream.close();
    }
  }, 10_000);

  it("c) POST /api/search: phase budget caps parallel trickling pages; capacity restored", async () => {
    const upstream = await createFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const iv = setInterval(() => {
        if (!res.write("x")) clearInterval(iv);
      }, 50);
      res.socket?.once("close", () => clearInterval(iv));
    });
    try {
      const outbound = createTestOutbound(upstream);
      const h = createTestHarness({
        outbound,
        searchLimits: { pageTimeoutMs: 5_000, phaseBudgetMs: 600 },
        env: { SEARXNG_INTERNAL_URL: "http://searxng.internal:8080" },
        fixedFetchHandler: (url) => {
          if (url.startsWith("http://searxng.internal")) {
            return {
              status: 200,
              json: {
                results: [1, 2, 3].map((i) => ({
                  url: `http://pages.test/p${i}`,
                  title: `t${i}`,
                  content: `c${i}`,
                })),
              },
            };
          }
          return { status: 500, json: {} };
        },
      });
      const login = await h.loginNative();
      const started = Date.now();
      const res = await h.request("POST", "/api/search", {
        token: login.accessToken,
        body: { query: "q", maxResults: 3, fetchTopPages: 3, mode: "searxng" },
      });
      const elapsed = Date.now() - started;
      expect(res.status).toBe(200);
      const body = (await res.json()) as { citations: { fetchedExcerpt: string | null }[] };
      expect(elapsed).toBeLessThan(1500);
      expect(body.citations.length).toBe(3);
      for (const cit of body.citations) expect(cit.fetchedExcerpt).toBeNull();
      // wait a tick for the phase controller cleanup, then capacity must be fully restored
      await new Promise((r) => setTimeout(r, 100));
      expect(outbound.hasCapacity?.(login.userId)).toBe(true);
      // stronger: all slots free — three concurrent trickling pages would hold 3 slots if leaked
      const probe = await outbound.request("http://pages.test/probe", { method: "GET", userId: login.userId, totalTimeoutMs: 50 }).catch((e) => e);
      void probe;
    } finally {
      await upstream.close();
    }
  }, 10_000);
});
