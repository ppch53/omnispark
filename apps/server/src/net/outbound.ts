import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import { Agent, request as undiciRequest } from "undici";
import { isPublicAddress, validateStaticUrl } from "./ip-policy.js";

export type OutboundErrorCode =
  | "ssrf_blocked"
  | "timeout"
  | "body_too_large"
  | "connect_failed"
  | "too_many_concurrent";

export class OutboundError extends Error {
  readonly code: OutboundErrorCode;
  constructor(code: OutboundErrorCode, message?: string) {
    super(message ?? code);
    this.name = "OutboundError";
    this.code = code;
  }
}

export interface OutboundOptions {
  lookup?: (hostname: string) => Promise<{ address: string; family: 4 | 6 }[]>;
  dial?: (target: { address: string; port: number; hostname: string; tls: boolean }) => net.Socket | tls.TLSSocket;
  allowHttp?: boolean;
  allowedPorts?: number[];
  maxConcurrentPerUser?: number;
  maxConcurrentGlobal?: number;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<Uint8Array>;
  release(): void;
}

function defaultLookup(hostname: string): Promise<{ address: string; family: 4 | 6 }[]> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true }) as Promise<
    { address: string; family: 4 | 6 }[]
  >;
}

export function createOutboundClient(opts: OutboundOptions = {}) {
  const lookup = opts.lookup ?? defaultLookup;
  const allowHttp = opts.allowHttp === true;
  const allowedPorts = opts.allowedPorts ?? (allowHttp ? [443, 80] : [443]);
  const maxPerUser = opts.maxConcurrentPerUser ?? 6;
  const maxGlobal = opts.maxConcurrentGlobal ?? 64;
  const perUser = new Map<string, number>();
  let globalCount = 0;

  function hasCapacity(userId: string): boolean {
    return globalCount < maxGlobal && (perUser.get(userId) ?? 0) < maxPerUser;
  }

  function acquire(userId: string): void {
    if (globalCount >= maxGlobal) throw new OutboundError("too_many_concurrent");
    const count = perUser.get(userId) ?? 0;
    if (count >= maxPerUser) throw new OutboundError("too_many_concurrent");
    perUser.set(userId, count + 1);
    globalCount += 1;
  }

  function releaseSlot(userId: string): void {
    const count = perUser.get(userId) ?? 0;
    if (count > 0) perUser.set(userId, count - 1);
    if (globalCount > 0) globalCount -= 1;
  }

  function makeConnector(hostname: string, port: number, useTls: boolean, connectTimeoutMs: number) {
    return (connectOpts: unknown, cb: (err: Error | null, socket?: net.Socket) => void): void => {
      void connectOpts;
      void (async () => {
        try {
          const addresses = await lookup(hostname);
          if (addresses.length === 0) throw new OutboundError("ssrf_blocked");
          for (const a of addresses) {
            if (!isPublicAddress(a.address)) throw new OutboundError("ssrf_blocked");
          }
          const target = addresses[0]!;
          let socket: net.Socket | tls.TLSSocket;
          if (opts.dial) {
            socket = opts.dial({ address: target.address, port, hostname, tls: useTls });
          } else if (useTls) {
            socket = tls.connect({ host: target.address, port, servername: hostname });
          } else {
            socket = net.connect({ host: target.address, port });
          }
          const timer = setTimeout(() => {
            socket.destroy();
            onFail(new OutboundError("timeout"));
          }, connectTimeoutMs);
          timer.unref?.();
          let settled = false;
          const cleanup = () => {
            clearTimeout(timer);
            socket.removeListener("error", onError);
            socket.removeListener("connect", onReady);
            socket.removeListener("secureConnect", onReady);
          };
          const onReady = () => {
            if (settled) return;
            settled = true;
            cleanup();
            cb(null, socket);
          };
          const onError = (err: Error) => {
            if (settled) return;
            settled = true;
            cleanup();
            cb(err instanceof OutboundError ? err : new OutboundError("connect_failed", String(err?.message ?? err)));
          };
          function onFail(err: OutboundError) {
            onError(err);
          }
          socket.once(useTls ? "secureConnect" : "connect", onReady);
          socket.once("error", onError);
        } catch (e) {
          cb(e instanceof OutboundError ? e : new OutboundError("connect_failed"));
        }
      })();
    };
  }

  async function request(
    url: string,
    init: {
      method: "GET" | "POST";
      headers?: Record<string, string>;
      body?: string;
      userId: string;
      signal?: AbortSignal;
      connectTimeoutMs?: number;
      headersTimeoutMs?: number;
      bodyTimeoutMs?: number;
      totalTimeoutMs?: number;
    },
  ): Promise<OutboundResponse> {
    let parsed: URL;
    try {
      parsed = validateStaticUrl(url, { allowHttp, allowedPorts });
    } catch {
      throw new OutboundError("ssrf_blocked");
    }
    acquire(init.userId);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
    const useTls = parsed.protocol === "https:";
    const connectTimeoutMs = init.connectTimeoutMs ?? 5000;

    const agent = new Agent({
      connect: makeConnector(hostname, port, useTls, connectTimeoutMs) as never,
      pipelining: 0,
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      releaseSlot(init.userId);
      void agent.close().catch(() => {});
    };

    let totalTimer: NodeJS.Timeout | null = null;
    let signal = init.signal;
    let combinedController: AbortController | null = null;
    if (init.signal != null || init.totalTimeoutMs != null) {
      combinedController = new AbortController();
      if (signal) {
        if (signal.aborted) combinedController.abort();
        else signal.addEventListener("abort", () => combinedController!.abort(), { once: true });
      }
      if (init.totalTimeoutMs != null) {
        totalTimer = setTimeout(() => combinedController!.abort(), init.totalTimeoutMs);
        totalTimer.unref?.();
      }
      signal = combinedController.signal;
    }
    const clearTotalTimer = () => {
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    };

    try {
      const res = await undiciRequest(parsed.toString(), {
        dispatcher: agent,
        method: init.method,
        headers: init.headers ?? {},
        body: init.body,
        signal,
        headersTimeout: init.headersTimeoutMs ?? 10_000,
        bodyTimeout: init.bodyTimeoutMs ?? init.headersTimeoutMs ?? 10_000,
      });
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
        else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
      }
      const bodyStream = res.body;
      let abortedMidBody = false;
      combinedController?.signal.addEventListener(
        "abort",
        () => {
          abortedMidBody = true;
          bodyStream.on("error", () => {});
          bodyStream.destroy();
        },
        { once: true },
      );
      const iterable = (async function* (): AsyncIterable<Uint8Array> {
        try {
          for await (const chunk of bodyStream) {
            yield chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
          }
          if (abortedMidBody) throw new OutboundError("timeout");
        } catch (e) {
          if (abortedMidBody) throw new OutboundError("timeout");
          throw e;
        } finally {
          clearTotalTimer();
          release();
        }
      })();
      return {
        status: res.statusCode,
        headers,
        body: iterable,
        release: () => {
          try {
            // swallow the AbortError undici emits when destroying a partially-read body
            bodyStream.on("error", () => {});
            bodyStream.destroy();
          } catch {
            // ignore
          }
          release();
        },
      };
    } catch (e) {
      clearTotalTimer();
      release();
      if (e instanceof OutboundError) throw e;
      const msg = String((e as Error)?.name ?? "");
      if ((e as Error)?.name === "AbortError" || msg.includes("Abort")) {
        throw new OutboundError("timeout");
      }
      if ((e as { code?: string })?.code === "UND_ERR_HEADERS_TIMEOUT" || (e as { code?: string })?.code === "UND_ERR_BODY_TIMEOUT") {
        throw new OutboundError("timeout");
      }
      const cause = (e as { cause?: unknown })?.cause;
      if (cause instanceof OutboundError) throw cause;
      if (cause instanceof Error && cause.message === "ssrf_blocked") throw new OutboundError("ssrf_blocked");
      // connector errors surface as cause
      const deep = (e as { cause?: { message?: string; code?: string } })?.cause;
      if (deep && typeof deep === "object" && "code" in deep) {
        const code = (deep as { code?: string }).code;
        if (code === "ssrf_blocked" || code === "timeout" || code === "connect_failed") {
          throw new OutboundError(code as OutboundErrorCode);
        }
      }
      throw new OutboundError("connect_failed", String((e as Error)?.message ?? e));
    }
  }

  async function readBody(res: OutboundResponse, maxBytes: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > maxBytes) throw new OutboundError("body_too_large");
        chunks.push(chunk);
      }
    } finally {
      res.release();
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  function validateUrl(url: string): boolean {
    try {
      validateStaticUrl(url, { allowHttp, allowedPorts });
      return true;
    } catch {
      return false;
    }
  }

  return { hasCapacity, validateUrl, request, readBody };
}
