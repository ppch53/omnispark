import { AwsClient } from "aws4fetch";
import {
  ObjectTooLargeError,
  PreconditionFailedError,
  type ObjectStore,
} from "./object-store.js";

export interface R2Config {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  accountId: string;
}

const TIMEOUT_MS = 30_000;

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** S3-compatible object store (Cloudflare R2) using path-style URLs. */
export class R2ObjectStore implements ObjectStore {
  private client: AwsClient;
  private base: string;
  private fetchFn: typeof fetch;

  private timeoutMs: number;

  constructor(config: R2Config, fetchFn: typeof fetch = fetch, opts: { timeoutMs?: number } = {}) {
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: "s3",
      region: "auto",
    });
    this.base = `${stripTrailingSlash(config.endpoint)}/${config.bucket}`;
    this.fetchFn = fetchFn;
    this.timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  }

  private objectUrl(key: string): string {
    return `${this.base}/${encodeKey(key)}`;
  }

  private async signedFetch(
    url: string,
    init: Parameters<AwsClient["sign"]>[1] & { signQuery?: boolean },
    timeoutMs = TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const signed = await this.client.sign(url, init);
      const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      return await this.fetchFn(signed, { signal: combined });
    } finally {
      clearTimeout(timer);
    }
  }

  async presignPut(
    key: string,
    o: { contentType: string; contentLength: number; expiresInSec: number },
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(o.expiresInSec));
    const signed = await this.client.sign(url.toString(), {
      method: "PUT",
      headers: {
        "content-type": o.contentType,
        "content-length": String(o.contentLength),
      },
      aws: { signQuery: true, allHeaders: true },
    });
    return {
      url: signed.url,
      headers: { "Content-Type": o.contentType, "Content-Length": String(o.contentLength) },
    };
  }

  async presignGet(
    key: string,
    o: { expiresInSec: number; responseContentType?: string; responseContentDisposition?: string },
  ): Promise<string> {
    const url = new URL(this.objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(o.expiresInSec));
    if (o.responseContentType) url.searchParams.set("response-content-type", o.responseContentType);
    if (o.responseContentDisposition) {
      url.searchParams.set("response-content-disposition", o.responseContentDisposition);
    }
    const signed = await this.client.sign(url.toString(), {
      method: "GET",
      aws: { signQuery: true, allHeaders: true },
    });
    return signed.url;
  }

  async getObject(key: string, o: { maxBytes: number; signal?: AbortSignal }): Promise<{ bytes: Uint8Array; etag: string | null } | null> {
    // one deadline covers headers AND the body read
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();
    const combined = o.signal ? AbortSignal.any([controller.signal, o.signal]) : controller.signal;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    // proactively cancel the body stream on abort: pending read() calls then resolve,
    // even when the underlying fetch implementation does not propagate the signal itself
    const onAbort = () => {
      void reader?.cancel().catch(() => {});
    };
    combined.addEventListener("abort", onAbort);
    try {
      const signed = await this.client.sign(this.objectUrl(key), { method: "GET" });
      const res = await this.fetchFn(signed, { signal: combined });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`r2 getObject failed: ${res.status}`);
      if (!res.body) throw new Error("r2 getObject: no body");
      reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        if (combined.aborted) throw new Error("aborted");
        const { done, value } = await reader.read();
        if (done) break;
        if (combined.aborted) throw new Error("aborted");
        total += value.length;
        if (total > o.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ObjectTooLargeError();
        }
        chunks.push(value);
      }
      if (combined.aborted) throw new Error("aborted");
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        bytes.set(c, offset);
        offset += c.length;
      }
      return { bytes, etag: res.headers.get("etag") };
    } finally {
      clearTimeout(timer);
      combined.removeEventListener("abort", onAbort);
      if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    }
  }

  async putObject(
    key: string,
    bytes: Uint8Array,
    o: { contentType: string; contentDisposition?: string; ifNoneMatch?: "*" },
  ): Promise<{ etag: string | null }> {
    const headers: Record<string, string> = {
      "content-type": o.contentType,
      "content-length": String(bytes.length),
    };
    if (o.contentDisposition) headers["content-disposition"] = o.contentDisposition;
    if (o.ifNoneMatch) headers["if-none-match"] = o.ifNoneMatch;
    const res = await this.signedFetch(this.objectUrl(key), {
      method: "PUT",
      headers,
      body: bytes as never,
    });
    if (res.status === 412) throw new PreconditionFailedError();
    if (!res.ok) throw new Error(`r2 putObject failed: ${res.status}`);
    return { etag: res.headers.get("etag") };
  }

  async deleteObject(key: string): Promise<void> {
    const res = await this.signedFetch(this.objectUrl(key), { method: "DELETE" });
    if (res.status === 404 || res.ok) return;
    throw new Error(`r2 deleteObject failed: ${res.status}`);
  }

  async listObjects(prefix: string): Promise<{ key: string; size: number; lastModified: number }[]> {
    const out: { key: string; size: number; lastModified: number }[] = [];
    let token: string | null = null;
    for (;;) {
      const url = new URL(`${this.base}`);
      url.searchParams.set("list-type", "2");
      url.searchParams.set("prefix", prefix);
      if (token) url.searchParams.set("continuation-token", token);
      const res = await this.signedFetch(url.toString(), { method: "GET" });
      if (!res.ok) throw new Error(`r2 listObjects failed: ${res.status}`);
      const xml = await res.text();
      const keyRe = /<Key>([\s\S]*?)<\/Key>/g;
      const sizes = [...xml.matchAll(/<Size>(\d+)<\/Size>/g)].map((m) => Number(m[1]));
      const modified = [...xml.matchAll(/<LastModified>([^<]+)<\/LastModified>/g)].map((m) =>
        new Date(m[1]!).getTime(),
      );
      const keys = [...xml.matchAll(keyRe)].map((m) => decodeXml(m[1]!));
      keys.forEach((k, i) => {
        out.push({ key: k, size: sizes[i] ?? 0, lastModified: modified[i] ?? 0 });
      });
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      const next = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
      if (!truncated || !next) break;
      token = decodeXml(next[1]!);
    }
    return out;
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
