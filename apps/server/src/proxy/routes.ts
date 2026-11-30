import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { stream } from "hono/streaming";
import {
  ProxyChatRequestSchema,
  type NormalizedSseEvent,
  type ProviderKind,
  type ProxyChatRequest,
  type UpstreamImagePart,
} from "@omnispark/shared";
import {
  buildUpstreamRequest,
  parseUpstreamStream,
  mapUpstreamHttpError,
  normalizedError,
  encodeNormalizedSseEvent,
} from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { makeRequireAuth } from "../auth/middleware.js";
import { ApiException, invalidRequest } from "../lib/errors.js";
import { resolveProxyTarget } from "../providers/routes.js";
import { validateStaticUrl } from "../net/ip-policy.js";
import { OutboundError } from "../net/outbound.js";
import type { AttachmentRow } from "../sync/serialize.js";
import { checkAttachmentAccess } from "../attachments/access.js";
import { sessionState } from "../auth/tokens.js";
import { ConcurrencyGate } from "../lib/concurrency.js";

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PROXY_IMAGES = 8;
const MAX_PROXY_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
const UPSTREAM_ERROR_BODY_BYTES = 64 * 1024;

interface LoadedImage {
  attachmentId: string;
  mimeType: string;
  dataBase64: string;
}

function attachmentRow(deps: AppDeps, id: string): AttachmentRow | undefined {
  return deps.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
}

function checkProxyAttachment(deps: AppDeps, id: string, userId: string, now: number): AttachmentRow {
  const row = attachmentRow(deps, id);
  const access = checkAttachmentAccess(deps.db, row, userId, now, { requireReady: true });
  if (!access.ok) {
    if (access.reason === "expired") throw new ApiException(410, "selection_expired");
    throw new ApiException(400, "invalid_request");
  }
  if (row!.kind !== "image") throw new ApiException(400, "invalid_request");
  return row!;
}

async function loadProxyImages(
  deps: AppDeps,
  gate: ConcurrencyGate,
  userId: string,
  attachmentIds: string[],
  prepSignal: AbortSignal,
  now: number,
): Promise<LoadedImage[]> {
  if (!deps.objectStore) throw new ApiException(503, "storage_unavailable");
  if (attachmentIds.length > MAX_PROXY_IMAGES) {
    throw new ApiException(413, "payload_too_large", { details: { reason: "too_many_images" } });
  }
  const rows = attachmentIds.map((id) => checkProxyAttachment(deps, id, userId, now));
  const declaredTotal = rows.reduce((sum, r) => sum + (r.size_bytes ?? r.declared_size), 0);
  if (declaredTotal > MAX_PROXY_IMAGE_TOTAL_BYTES) {
    throw new ApiException(413, "payload_too_large", { details: { reason: "image_bytes_exceeded" } });
  }
  const release = gate.tryAcquire(userId);
  if (!release) throw new ApiException(429, "too_many_concurrent_requests");
  try {
    const images: LoadedImage[] = [];
    let loadedBytes = 0;
    for (const row of rows) {
      const remaining = MAX_PROXY_IMAGE_TOTAL_BYTES - loadedBytes;
      let obj: { bytes: Uint8Array; etag: string | null } | null;
      try {
        obj = await deps.objectStore.getObject(row.r2_key!, {
          maxBytes: Math.min(MAX_IMAGE_BYTES, remaining),
          signal: prepSignal,
        });
      } catch (e) {
        if (e instanceof Error && e.name === "ObjectTooLargeError") {
          throw new ApiException(413, "payload_too_large", { details: { reason: "image_bytes_exceeded" } });
        }
        throw e;
      }
      if (!obj) throw new ApiException(400, "invalid_request");
      loadedBytes += obj.bytes.length;
      images.push({
        attachmentId: row.id,
        mimeType: row.mime_type,
        dataBase64: Buffer.from(obj.bytes).toString("base64"),
      });
    }
    return images;
  } finally {
    release();
  }
}


function buildRequest(
  target: { row: { kind: string; base_url: string | null }; apiKey: string },
  body: ProxyChatRequest,
  images: LoadedImage[],
) {
  return buildUpstreamRequest(target.row.kind as ProviderKind, {
    baseUrl: target.row.base_url,
    apiKey: target.apiKey,
    modelId: body.modelId,
    messages: body.messages.map((m) => ({
      role: m.role,
      content: m.content,
      images: m.attachmentIds
        .map((id) => images.find((img) => img.attachmentId === id))
        .filter((x): x is LoadedImage => x != null)
        .map((x): UpstreamImagePart => ({ mimeType: x.mimeType, dataBase64: x.dataBase64 })),
    })),
    temperature: body.temperature,
    maxOutputTokens: body.maxOutputTokens,
    reasoning: body.reasoning ?? null,
    enableNativeWebSearch: body.enableNativeWebSearch,
  });
}

function isAllowedUrl(deps: AppDeps, url: string): boolean {
  if (deps.outbound.validateUrl) return deps.outbound.validateUrl(url);
  try {
    validateStaticUrl(url, { allowHttp: false });
    return true;
  } catch {
    return false;
  }
}

export function createProxyRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();
  const imagePrepGate = new ConcurrencyGate({ perKey: 2, global: 8 });

  app.post("/chat/completions", requireAuth, async (c) => {
    const auth = c.var.auth;
    const userId = auth.user.id;
    let raw: string;
    try {
      raw = await c.req.text();
    } catch {
      throw new ApiException(400, "invalid_request");
    }
    let json: unknown;
    try {
      json = JSON.parse(raw.trim() === "" ? "{}" : raw);
    } catch {
      throw new ApiException(400, "invalid_request");
    }
    const parsed = ProxyChatRequestSchema.safeParse(json);
    if (!parsed.success) throw invalidRequest(parsed.error);
    const body = parsed.data;
    const now = deps.clock.now();

    // registered before any slow prep so revocation/disable/shutdown covers the whole pre-stream phase
    const streamHandle = deps.streams.register({ userId, deviceId: auth.deviceId });
    try {
      const prepSignal = AbortSignal.any([streamHandle.signal, c.req.raw.signal]);

      // fast-fail authorization before any object-store read; re-resolved fresh after the reads
      resolveProxyTarget(deps, userId, body.providerId, body.modelId);

      const attachmentIds = [...new Set(body.messages.flatMap((m) => m.attachmentIds))];
      let images: LoadedImage[] = [];
      let prepError: unknown = null;
      try {
        if (attachmentIds.length > 0) {
          images = await loadProxyImages(deps, imagePrepGate, userId, attachmentIds, prepSignal, now);
        }
      } catch (e) {
        prepError = e;
      }

      // final recheck: revocation/disable/shadow during the object-store wait must not reach upstream
      const state = sessionState(deps.db, auth.deviceId, userId);
      if (state === "revoked") throw new ApiException(401, "unauthorized");
      if (state === "disabled") throw new ApiException(403, "account_disabled");
      if (prepSignal.aborted) {
        const reason = streamHandle.signal.aborted ? (streamHandle.signal as unknown as { reason?: unknown }).reason : null;
        if (reason === "shutdown") throw new ApiException(503, "unavailable");
        throw new ApiException(400, "invalid_request");
      }
      if (prepError != null) throw prepError;

      const target = resolveProxyTarget(deps, userId, body.providerId, body.modelId);
      for (const id of attachmentIds) checkProxyAttachment(deps, id, userId, deps.clock.now());

      // static URL validation of the provider base URL before streaming.
      // the upstream URL is independent of message content — text-only build avoids
      // building the multi-MiB base64 body twice (the real body is built in-stream)
      const probeReq = buildRequest(
        target,
        { ...body, messages: body.messages.map((m) => ({ ...m, attachmentIds: [] })) },
        [],
      );
      if (!isAllowedUrl(deps, probeReq.url)) throw new ApiException(400, "ssrf_blocked");

      if (deps.outbound.hasCapacity && !deps.outbound.hasCapacity(userId)) {
        throw new ApiException(429, "too_many_concurrent_requests");
      }
      const startedAt = deps.clock.now();
      const requestId = randomUUID();
      let usageRow: {
        promptTokens: number | null;
        completionTokens: number | null;
        reasoningTokens: number | null;
      } = { promptTokens: null, completionTokens: null, reasoningTokens: null };
      let terminalErrorCode: string | null = null;

      c.header("Content-Type", "text/event-stream; charset=utf-8");
      c.header("Cache-Control", "no-cache, no-transform");
      c.header("X-Accel-Buffering", "no");
      c.header("Connection", "keep-alive");

      return stream(c, async (s) => {
        let finished = false;
        const writeEvent = async (ev: NormalizedSseEvent): Promise<void> => {
          if (finished) return;
          if (ev.type === "error") terminalErrorCode = ev.code;
          if (ev.type === "usage") {
            usageRow = {
              promptTokens: ev.promptTokens,
              completionTokens: ev.completionTokens,
              reasoningTokens: ev.reasoningTokens ?? null,
            };
          }
          if (ev.type === "done" || ev.type === "error") finished = true;
          await s.write(encodeNormalizedSseEvent(ev));
        };

        await writeEvent({ type: "start", requestId, modelId: body.modelId });

        // one AbortController combining client disconnect, revocation, idle, max duration
        const controller = new AbortController();
        const clientSignal = c.req.raw.signal;
        const onClientAbort = () => controller.abort("client");
        if (clientSignal.aborted) controller.abort("client");
        else clientSignal.addEventListener("abort", onClientAbort, { once: true });
        const onRevoked = () => controller.abort("revoked");
        if (streamHandle.signal.aborted) controller.abort("revoked");
        else streamHandle.signal.addEventListener("abort", onRevoked, { once: true });

        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const resetIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => controller.abort("idle"), deps.limits.sse.IDLE_TIMEOUT_MS);
          idleTimer.unref?.();
        };
        resetIdle();
        const maxTimer = setTimeout(() => controller.abort("max_duration"), deps.limits.sse.MAX_DURATION_MS);
        maxTimer.unref?.();
        const pingTimer = setInterval(() => {
          if (!finished) void s.write(": ping\n\n").catch(() => {});
        }, deps.limits.ssePingMs);
        pingTimer.unref?.();

        const cleanup = () => {
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(maxTimer);
          clearInterval(pingTimer);
          streamHandle.release();
        };

        const abortReason = (): string => {
          const r = controller.signal.aborted ? (controller.signal as { reason?: unknown }).reason : null;
          return typeof r === "string" ? r : "";
        };

        try {
          // last synchronous recheck before any byte goes upstream
          if (controller.signal.aborted) {
            await writeAbortOrTimeout(writeEvent, abortReason());
            return;
          }
          if (sessionState(deps.db, auth.deviceId, userId) !== "active") {
            await writeEvent(normalizedError("aborted", false));
            return;
          }
          let fresh;
          try {
            fresh = resolveProxyTarget(deps, userId, body.providerId, body.modelId);
          } catch {
            await writeEvent(normalizedError("model_not_allowed", false));
            return;
          }
          try {
            for (const id of attachmentIds) checkProxyAttachment(deps, id, userId, deps.clock.now());
          } catch {
            await writeEvent(normalizedError("aborted", false));
            return;
          }
          // no await between the rechecks above and dispatch below
          const upstreamReq = buildRequest(fresh, body, images);
          if (!isAllowedUrl(deps, upstreamReq.url)) {
            await writeEvent(normalizedError("upstream_unavailable", false));
            return;
          }

          let upstream;
          try {
            upstream = await deps.outbound.request(upstreamReq.url, {
              method: upstreamReq.method,
              headers: upstreamReq.headers,
              body: upstreamReq.body,
              userId,
              signal: controller.signal,
              connectTimeoutMs: 5000,
              headersTimeoutMs: deps.limits.sse.IDLE_TIMEOUT_MS,
              bodyTimeoutMs: 0,
            });
          } catch (e) {
            if (e instanceof OutboundError && e.code === "too_many_concurrent") {
              await writeEvent(normalizedError("upstream_unavailable", true));
              return;
            }
            if (e instanceof OutboundError && e.code === "ssrf_blocked") {
              await writeEvent(normalizedError("upstream_unavailable", false));
              return;
            }
            if (controller.signal.aborted) {
              await writeAbortOrTimeout(writeEvent, abortReason());
              return;
            }
            await writeEvent(normalizedError("upstream_unavailable", true));
            return;
          }

          if (upstream.status < 200 || upstream.status >= 300) {
            // read a small prefix for classification only; never echoed
            let bodyText = "";
            try {
              const bytes = await deps.outbound.readBody(upstream, UPSTREAM_ERROR_BODY_BYTES);
              bodyText = new TextDecoder().decode(bytes);
            } catch {
              // classification still proceeds with empty body
            }
            await writeEvent(mapUpstreamHttpError(fresh.row.kind as ProviderKind, upstream.status, bodyText));
            return;
          }

          const parser = parseUpstreamStream(fresh.row.kind as ProviderKind, {
            maxEventBytes: deps.limits.sse.MAX_EVENT_BYTES,
          });
          const decoder = new TextDecoder();
          let totalBytes = 0;

          const emitAll = async (events: NormalizedSseEvent[]): Promise<void> => {
            for (const ev of events) {
              await writeEvent(ev);
              if ((ev.type === "error" && ev.code === "stream_budget_exceeded") || finished) {
                if (ev.type === "error" && ev.code === "stream_budget_exceeded") upstream.release();
                break;
              }
            }
          };

          try {
            for await (const chunk of upstream.body) {
              if (finished || controller.signal.aborted) {
                upstream.release();
                break;
              }
              resetIdle();
              totalBytes += chunk.length;
              if (totalBytes > deps.limits.sse.MAX_TOTAL_BYTES) {
                upstream.release();
                await emitAll(parser.fail("stream_budget_exceeded", false));
                break;
              }
              await emitAll(parser.push(decoder.decode(chunk, { stream: true })));
              if (parser.finished) upstream.release();
            }
            if (!finished) {
              if (controller.signal.aborted) {
                upstream.release();
                await writeAbortOrTimeout(writeEvent, abortReason());
              } else {
                await emitAll(parser.push(decoder.decode()));
                if (!finished) await emitAll(parser.end());
              }
            }
          } catch (e) {
            upstream.release();
            if (!finished) {
              if (controller.signal.aborted) {
                await writeAbortOrTimeout(writeEvent, abortReason());
              } else {
                await writeEvent(normalizedError("upstream_unavailable", true));
              }
            }
          }
        } finally {
          cleanup();
          // usage_logs row at the end; never includes bodies/keys/urls
          try {
            deps.db
              .prepare(
                `INSERT INTO usage_logs (user_id, provider_id, model_id, prompt_tokens, completion_tokens, reasoning_tokens, latency_ms, error_code, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                userId,
                body.providerId,
                body.modelId,
                usageRow.promptTokens,
                usageRow.completionTokens,
                usageRow.reasoningTokens,
                Math.max(0, deps.clock.now() - startedAt),
                terminalErrorCode,
                deps.clock.now(),
              );
          } catch {
            // logging failure must not break the stream
          }
        }
      });
    } catch (e) {
      streamHandle.release();
      throw e;
    }
  });

  return app;
}

async function writeAbortOrTimeout(
  writeEvent: (ev: NormalizedSseEvent) => Promise<void>,
  reason: string,
): Promise<void> {
  if (reason === "revoked") {
    await writeEvent(normalizedError("aborted", false));
  } else if (reason === "idle" || reason === "max_duration") {
    await writeEvent(normalizedError("timeout", true));
  }
  // client disconnect: no more writes (the client is gone)
}
