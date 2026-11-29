import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { stream } from "hono/streaming";
import {
  ProxyChatRequestSchema,
  type NormalizedSseEvent,
  type ProviderKind,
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

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const UPSTREAM_ERROR_BODY_BYTES = 64 * 1024;

interface LoadedImage {
  attachmentId: string;
  mimeType: string;
  dataBase64: string;
}

export function createProxyRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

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

    // resolve provider + model authorization
    const target = resolveProxyTarget(deps, userId, body.providerId, body.modelId);

    // validate attachments: mine, ready, image, not exclusively referenced by expired selections
    const attachmentIds = [...new Set(body.messages.flatMap((m) => m.attachmentIds))];
    const images: LoadedImage[] = [];
    if (attachmentIds.length > 0) {
      if (!deps.objectStore) throw new ApiException(503, "storage_unavailable");
      for (const id of attachmentIds) {
        const row = deps.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as
          | AttachmentRow
          | undefined;
        if (!row || row.user_id !== userId || row.status !== "ready" || row.kind !== "image") {
          throw new ApiException(400, "invalid_request");
        }
        const refs = deps.db
          .prepare(
            `SELECT c.type, c.expires_at, c.deleted_at FROM message_attachments ma
             JOIN messages m ON m.id = ma.message_id
             JOIN conversations c ON c.id = m.conversation_id
             WHERE ma.attachment_id = ?`,
          )
          .all(id) as { type: string; expires_at: number | null; deleted_at: number | null }[];
        const usable = refs.some(
          (r) =>
            r.deleted_at == null &&
            !(r.type === "selection" && r.expires_at != null && r.expires_at <= now),
        );
        if (refs.length > 0 && !usable) throw new ApiException(410, "selection_expired");
        const obj = await deps.objectStore.getObject(row.r2_key!, { maxBytes: MAX_IMAGE_BYTES });
        if (!obj) throw new ApiException(400, "invalid_request");
        images.push({
          attachmentId: id,
          mimeType: row.mime_type,
          dataBase64: Buffer.from(obj.bytes).toString("base64"),
        });
      }
    }

    // static URL validation of the provider base URL before streaming
    const upstreamReq = buildUpstreamRequest(target.row.kind as ProviderKind, {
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
    const urlOk = deps.outbound.validateUrl
      ? deps.outbound.validateUrl(upstreamReq.url)
      : (() => {
          try {
            validateStaticUrl(upstreamReq.url, { allowHttp: false });
            return true;
          } catch {
            return false;
          }
        })();
    if (!urlOk) throw new ApiException(400, "ssrf_blocked");

    if (deps.outbound.hasCapacity && !deps.outbound.hasCapacity(userId)) {
      throw new ApiException(429, "too_many_concurrent_requests");
    }
    const streamHandle = deps.streams.register({ userId, deviceId: auth.deviceId });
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
          await writeEvent(mapUpstreamHttpError(target.row.kind as ProviderKind, upstream.status, bodyText));
          return;
        }

        const parser = parseUpstreamStream(target.row.kind as ProviderKind, {
          maxEventBytes: deps.limits.sse.MAX_EVENT_BYTES,
        });
        const decoder = new TextDecoder();
        let totalBytes = 0;
        let upstreamDone = false;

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
              upstreamDone = true;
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
        void upstreamDone;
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
