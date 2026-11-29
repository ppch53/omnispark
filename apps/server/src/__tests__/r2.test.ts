import { describe, it, expect } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { R2ObjectStore } from "../storage/r2.js";
import { PreconditionFailedError } from "../storage/object-store.js";

interface FakeS3 {
  port: number;
  close(): Promise<void>;
  objects: Map<string, Uint8Array>;
  requests: { method: string; url: string; authorization: string | null; headers: http.IncomingHttpHeaders }[];
}

async function createFakeS3(opts: { failPut412?: boolean } = {}): Promise<FakeS3> {
  const objects = new Map<string, Uint8Array>();
  const requests: FakeS3["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      requests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        authorization: (req.headers.authorization as string) ?? null,
        headers: req.headers,
      });
      const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ""));
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") {
        if (req.headers["if-none-match"] === "*" && objects.has(key)) {
          res.writeHead(412);
          res.end();
          return;
        }
        objects.set(key, new Uint8Array(body));
        res.writeHead(200, { etag: `"etag-${objects.size}"` });
        res.end();
        return;
      }
      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const token = url.searchParams.get("continuation-token");
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const pageSize = 2;
        const start = token ? Number(token) : 0;
        const page = all.slice(start, start + pageSize);
        const truncated = start + pageSize < all.length;
        const contents = page
          .map(
            (k) =>
              `<Contents><Key>${k}</Key><Size>${objects.get(k)!.length}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>`,
          )
          .join("");
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0"?><ListBucketResult>${contents}<IsTruncated>${truncated}</IsTruncated>${
            truncated ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ""
          }</ListBucketResult>`,
        );
        return;
      }
      if (req.method === "GET") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { etag: '"e1"', "content-type": "application/octet-stream" });
        res.end(Buffer.from(obj));
        return;
      }
      if (req.method === "DELETE") {
        if (!objects.has(key)) {
          res.writeHead(404);
          res.end();
          return;
        }
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    objects,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

function makeStore(port: number): R2ObjectStore {
  return new R2ObjectStore(
    {
      endpoint: `http://127.0.0.1:${port}`,
      bucket: "bucket",
      accessKeyId: "test-akid",
      secretAccessKey: "test-secret",
      accountId: "acc",
    },
    fetch,
  );
}

describe("R2ObjectStore against fake S3", () => {
  it("put/get/delete round-trip with Authorization header and 412 mapping", async () => {
    const s3 = await createFakeS3();
    try {
      const store = makeStore(s3.port);
      await store.putObject("users/u1/file", new Uint8Array([1, 2, 3]), { contentType: "image/png" });
      expect(s3.requests[0]!.authorization).toMatch(/^AWS4-HMAC-SHA256/);
      const got = await store.getObject("users/u1/file", { maxBytes: 100 });
      expect(got).not.toBeNull();
      expect([...got!.bytes]).toEqual([1, 2, 3]);
      expect(got!.etag).toBeTruthy();
      // ifNoneMatch on existing key → 412
      await expect(
        store.putObject("users/u1/file", new Uint8Array([9]), { contentType: "image/png", ifNoneMatch: "*" }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      await store.deleteObject("users/u1/file");
      expect(await store.getObject("users/u1/file", { maxBytes: 100 })).toBeNull();
      // delete idempotent
      await store.deleteObject("users/u1/file");
    } finally {
      await s3.close();
    }
  });

  it("getObject enforces maxBytes while streaming", async () => {
    const s3 = await createFakeS3();
    try {
      const store = makeStore(s3.port);
      await store.putObject("big", new Uint8Array(10_000), { contentType: "application/octet-stream" });
      await expect(store.getObject("big", { maxBytes: 100 })).rejects.toMatchObject({ name: "ObjectTooLargeError" });
    } finally {
      await s3.close();
    }
  });

  it("getObject timeout covers a stalling body read and cancels the stream", async () => {
    let cancelled = false;
    const stallFetch = (() =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              // never enqueues again — simulates a stalled body
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "application/octet-stream" } },
        ),
      )) as typeof fetch;
    const store = new R2ObjectStore(
      { endpoint: "http://r2.test", bucket: "b", accessKeyId: "ak", secretAccessKey: "sk", accountId: "acc" },
      stallFetch,
      { timeoutMs: 200 },
    );
    const started = Date.now();
    await expect(store.getObject("users/u1/file", { maxBytes: 1024 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(cancelled).toBe(true);
  });

  it("presigned URLs carry X-Amz-Signature, X-Amz-Expires and signed content-type/content-length/host headers", async () => {
    const s3 = await createFakeS3();
    try {
      const store = makeStore(s3.port);
      const put = await store.presignPut("k", { contentType: "text/plain", contentLength: 42, expiresInSec: 300 });
      const url = new URL(put.url);
      expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
      expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
      const signedHeaders = url.searchParams.get("X-Amz-SignedHeaders") ?? "";
      expect(signedHeaders).toContain("content-type");
      expect(signedHeaders).toContain("content-length");
      expect(signedHeaders).toContain("host");
      expect(put.headers["Content-Type"]).toBe("text/plain");
      const getUrl = await store.presignGet("k", { expiresInSec: 120, responseContentType: "text/plain" });
      const gu = new URL(getUrl);
      expect(gu.searchParams.get("X-Amz-Signature")).toBeTruthy();
      expect(gu.searchParams.get("X-Amz-Expires")).toBe("120");
      expect(gu.searchParams.get("response-content-type")).toBe("text/plain");
    } finally {
      await s3.close();
    }
  });

  it("listObjects paginates with continuation tokens", async () => {
    const s3 = await createFakeS3();
    try {
      const store = makeStore(s3.port);
      for (const k of ["backups/a", "backups/b", "backups/c", "backups/d", "backups/e"]) {
        await store.putObject(k, new Uint8Array([1]), { contentType: "application/octet-stream" });
      }
      const all = await store.listObjects("backups/");
      expect(all.map((o) => o.key)).toEqual(["backups/a", "backups/b", "backups/c", "backups/d", "backups/e"]);
      const listCalls = s3.requests.filter((r) => r.url.includes("list-type=2"));
      expect(listCalls.length).toBeGreaterThan(1); // pagination actually happened
    } finally {
      await s3.close();
    }
  });
});
