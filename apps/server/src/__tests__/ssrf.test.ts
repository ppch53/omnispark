import { describe, it, expect } from "vitest";
import { isPublicAddress, validateStaticUrl } from "../net/ip-policy.js";
import { createOutboundClient, OutboundError } from "../net/outbound.js";
import { createFakeUpstream, createTestOutbound } from "./upstream.js";
import net from "node:net";

describe("isPublicAddress", () => {
  const blocked = [
    "127.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "0.0.0.0",
    "192.0.0.1",
    "198.18.0.1",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "2001:db8::1",
    "64:ff9b::a9fe:a9fe",
    "2002::1",
  ];
  for (const ip of blocked) {
    it(`blocks ${ip}`, () => expect(isPublicAddress(ip)).toBe(false));
  }
  const allowed = ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111", "1.1.1.1"];
  for (const ip of allowed) {
    it(`allows ${ip}`, () => expect(isPublicAddress(ip)).toBe(true));
  }
  it("rejects zoned addresses", () => expect(isPublicAddress("fe80::1%eth0")).toBe(false));
});

describe("validateStaticUrl", () => {
  it("rejects http when allowHttp false", () => {
    expect(() => validateStaticUrl("http://example.com/", { allowHttp: false })).toThrow();
    expect(() => validateStaticUrl("http://example.com/", { allowHttp: true })).not.toThrow();
  });
  it("rejects userinfo, localhost, non-default ports", () => {
    expect(() => validateStaticUrl("https://user:pw@example.com/", { allowHttp: false })).toThrow();
    expect(() => validateStaticUrl("https://localhost/", { allowHttp: false })).toThrow();
    expect(() => validateStaticUrl("https://x.localhost/", { allowHttp: false })).toThrow();
    expect(() => validateStaticUrl("https://example.com:8443/", { allowHttp: false })).toThrow();
    expect(() => validateStaticUrl("https://example.com:443/", { allowHttp: false })).not.toThrow();
    expect(() => validateStaticUrl("ftp://example.com/", { allowHttp: false })).toThrow();
  });
  it("rejects IP-literal hosts that are non-public, incl. WHATWG-normalized tricky literals", () => {
    const tricky = ["127.1", "2130706433", "0x7f.0.0.1", "0177.0.0.1", "169.254.169.254"];
    for (const host of tricky) {
      expect(() => validateStaticUrl(`http://${host}/`, { allowHttp: true })).toThrow();
    }
    const v6 = ["[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::127.0.0.1]", "[64:ff9b::a9fe:a9fe]", "[fd00::1]", "[fe80::1%25eth0]"];
    for (const host of v6) {
      expect(() => validateStaticUrl(`http://${host}/`, { allowHttp: true })).toThrow();
    }
    expect(() => validateStaticUrl("http://100.64.0.1/", { allowHttp: true })).toThrow();
    expect(() => validateStaticUrl("http://8.8.8.8/", { allowHttp: true })).not.toThrow();
    expect(() => validateStaticUrl("http://[2606:4700:4700::1111]/", { allowHttp: true })).not.toThrow();
  });
});

describe("outbound client", () => {
  it("blocks when any resolved address is non-public", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    try {
      const client = createTestOutbound(upstream, { lookupMap: { "secret-upstream.internal.example": "10.1.2.3" } });
      await expect(
        client.request("http://secret-upstream.internal.example/", { method: "GET", userId: "u" }),
      ).rejects.toMatchObject({ code: "ssrf_blocked" });
    } finally {
      await upstream.close();
    }
  });

  it("blocks when ANY of several addresses is non-public", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    try {
      const client = createOutboundClient({
        allowHttp: true,
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "192.168.0.1", family: 4 },
        ],
        dial: () => net.connect({ host: "127.0.0.1", port: upstream.port }),
      });
      await expect(client.request("http://x.test/", { method: "GET", userId: "u" })).rejects.toMatchObject({
        code: "ssrf_blocked",
      });
    } finally {
      await upstream.close();
    }
  });

  it("re-resolves DNS on every request (no pooling): resolution change is honored", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    try {
      let address = "93.184.216.34";
      const client = createOutboundClient({
        allowHttp: true,
        lookup: async () => [{ address, family: 4 }],
        dial: () => net.connect({ host: "127.0.0.1", port: upstream.port }),
      });
      const r1 = await client.request("http://x.test/", { method: "GET", userId: "u" });
      expect(r1.status).toBe(200);
      await client.readBody(r1, 1024);
      // DNS "changes" to a private address → next request must be blocked
      address = "10.9.9.9";
      await expect(client.request("http://x.test/", { method: "GET", userId: "u" })).rejects.toMatchObject({
        code: "ssrf_blocked",
      });
    } finally {
      await upstream.close();
    }
  });

  it("does not follow redirects (status 30x returned to caller)", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(302, { location: "http://evil.test/" });
      res.end();
    });
    try {
      const client = createTestOutbound(upstream);
      const res = await client.request("http://x.test/", { method: "GET", userId: "u" });
      expect(res.status).toBe(302);
      res.release();
    } finally {
      await upstream.close();
    }
  });

  it("enforces body size cap in readBody", async () => {
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(5000));
    });
    try {
      const client = createTestOutbound(upstream);
      const res = await client.request("http://x.test/", { method: "GET", userId: "u" });
      await expect(client.readBody(res, 1000)).rejects.toMatchObject({ code: "body_too_large" });
    } finally {
      await upstream.close();
    }
  });

  it("per-user concurrency semaphore rejects with too_many_concurrent", async () => {
    let releaseFirst: () => void = () => {};
    const upstream = await createFakeUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      releaseFirst = () => res.end();
    });
    try {
      const client = createTestOutbound(upstream, { maxConcurrentPerUser: 1, maxConcurrentGlobal: 4 });
      const r1 = await client.request("http://x.test/", { method: "GET", userId: "u" });
      // r1 is in-flight (body not fully consumed); second request same user → reject
      await expect(client.request("http://x.test/", { method: "GET", userId: "u" })).rejects.toMatchObject({
        code: "too_many_concurrent",
      });
      expect(client.hasCapacity?.("u")).toBe(false);
      // consume r1 to release
      releaseFirst();
      await client.readBody(r1, 10_000);
      expect(client.hasCapacity?.("u")).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it("static URL validation rejects before connecting", async () => {
    const client = createOutboundClient({ allowHttp: true, lookup: async () => [{ address: "8.8.8.8", family: 4 }] });
    await expect(client.request("http://127.1/", { method: "GET", userId: "u" })).rejects.toMatchObject({
      code: "ssrf_blocked",
    });
    await expect(client.request("http://user@x.test/", { method: "GET", userId: "u" })).rejects.toMatchObject({
      code: "ssrf_blocked",
    });
    const err = await client.request("http://x.test:9999/", { method: "GET", userId: "u" }).catch((e) => e);
    expect(err).toBeInstanceOf(OutboundError);
  });
});
