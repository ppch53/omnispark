import {
  NormalizedSseEventSchema,
  SSE_STREAM_LIMITS,
  buildUpstreamRequest,
  mapUpstreamHttpError,
  normalizedError,
  parseUpstreamStream,
  type NormalizedSseEvent,
  type OwnProviderView,
  type ProxyChatRequest,
} from "@omnispark/shared";
import {
  isAuthorizedWebDirectOrigin,
  resolveProviderUpstreamOrigin,
  type BoundDirectCredential,
} from "../lib/local-vault.js";

/**
 * Parses a POST `ReadableStream<Uint8Array>` emitting OmniSpark normalized SSE (`data: <json>\n\n`).
 * - Ignores `: ping` keepalive comments (CONTRACT §5.1);
 * - Enforces `SSE_STREAM_LIMITS` (per-event & cumulative byte budgets) client-side as defense-in-depth;
 * - Handles late-arriving citations emitted after text deltas;
 * - Gracefully terminates on `AbortSignal`.
 */
export async function* parseNormalizedSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<NormalizedSseEvent, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        yield { type: "done", finishReason: "aborted" };
        return;
      }
      const { value, done } = await reader.read();
      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > SSE_STREAM_LIMITS.MAX_TOTAL_BYTES) {
        yield {
          type: "error",
          code: "stream_budget_exceeded",
          message: "SSE stream exceeded cumulative size budget",
          retryable: false,
        };
        return;
      }

      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        const parsed = parseSseEventBlock(block);
        if (!parsed) continue;
        yield parsed;
        if (parsed.type === "done" || parsed.type === "error") {
          return;
        }
      }
    }

    if (buffer.trim().length > 0) {
      const tail = parseSseEventBlock(buffer);
      if (tail) {
        yield tail;
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      yield { type: "done", finishReason: "aborted" };
      return;
    }
    yield {
      type: "error",
      code: "internal",
      message:
        err instanceof Error ? err.message.slice(0, 200) : "SSE stream error",
      retryable: true,
    };
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore already-closed reader
    }
    reader.releaseLock();
  }
}

function parseSseEventBlock(block: string): NormalizedSseEvent | null {
  const lines = block.split("\n");
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;

  if (
    new TextEncoder().encode(payload).byteLength >
    SSE_STREAM_LIMITS.MAX_EVENT_BYTES
  ) {
    return {
      type: "error",
      code: "stream_budget_exceeded",
      message: "Single SSE event exceeded size budget",
      retryable: false,
    };
  }

  const parsedJson: unknown = JSON.parse(payload);
  return NormalizedSseEventSchema.parse(parsedJson);
}

/**
 * Request and stream formats come from the same adapters as the server.
 * Origin gates, byte budgets and cancellation remain enforced at the client.
 */
export async function* streamDirectUpstream(
  provider: OwnProviderView,
  credential: BoundDirectCredential,
  req: ProxyChatRequest,
  signal: AbortSignal,
  options?: { isNativeTauri?: boolean; fetch?: (url: string, init: RequestInit) => Promise<Response> },
): AsyncGenerator<NormalizedSseEvent, void, unknown> {
  if (signal.aborted) {
    yield { type: "done", finishReason: "aborted" };
    return;
  }
  const expectedOrigin = resolveProviderUpstreamOrigin(provider.kind, provider.baseUrl);
  if (!expectedOrigin || expectedOrigin !== credential.confirmedOrigin) {
    yield {
      type: "error", code: "upstream_auth", retryable: false,
      message: "直连渠道地址已变更或未确认，请先在「设置 → 渠道管理」重新确认本机 API Key",
    };
    return;
  }

  let built: ReturnType<typeof buildUpstreamRequest>;
  try {
    let baseUrl = provider.baseUrl?.trim() || null;
    // Older settings stored the Gemini host without an API version. Also accept
    // explicitly versioned bases, without adding a second /v1beta segment.
    if (provider.kind === "gemini" && baseUrl) {
      const url = new URL(baseUrl);
      if (url.pathname === "/" && !url.search && !url.hash) {
        baseUrl = `${baseUrl.replace(/\/+$/, "")}/v1beta`;
      }
    }
    built = buildUpstreamRequest(provider.kind, {
      baseUrl, apiKey: credential.apiKey, modelId: req.modelId,
      messages: req.messages, temperature: req.temperature,
      maxOutputTokens: req.maxOutputTokens, reasoning: req.reasoning,
      enableNativeWebSearch: req.enableNativeWebSearch,
    });
    if (new URL(built.url).origin !== credential.confirmedOrigin) {
      yield normalizedError("upstream_auth");
      return;
    }
  } catch {
    yield normalizedError("upstream_bad_request");
    return;
  }
  if (!options?.isNativeTauri && !isAuthorizedWebDirectOrigin(expectedOrigin)) {
    yield {
      type: "error", code: "upstream_bad_request", retryable: false,
      message: "当前 Web 构建受 CSP 限制，直连模式仅支持官方上游域名（OpenAI / Gemini / Anthropic / OpenRouter）；自定义地址请使用 vps_proxy 模式",
    };
    return;
  }

  yield { type: "start", requestId: `direct-${crypto.randomUUID()}`, modelId: req.modelId };
  const upstreamAbort = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => {
    upstreamAbort.abort();
    // Cancellation also releases pending reads on idle/non-browser streams.
    void reader?.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    const resp = await (options?.fetch ?? fetch)(built.url, {
      method: built.method, headers: built.headers, body: built.body,
      redirect: "error", credentials: "omit", signal: upstreamAbort.signal,
    });
    if (signal.aborted) {
      yield { type: "done", finishReason: "aborted" };
      return;
    }
    // Fail closed for non-browser transports that return redirects anyway.
    if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400)) {
      yield {
        type: "error", code: "upstream_bad_request", retryable: false,
        message: "已拦截直连上游重定向以防止本机凭据跨源泄露",
      };
      return;
    }
    if (!resp.ok) {
      yield mapUpstreamHttpError(provider.kind, resp.status);
      return;
    }
    if (!resp.body) {
      yield normalizedError("upstream_unavailable");
      return;
    }

    reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const parser = parseUpstreamStream(provider.kind, { maxEventBytes: SSE_STREAM_LIMITS.MAX_EVENT_BYTES });
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) {
        yield { type: "done", finishReason: "aborted" };
        return;
      }
      if (done) {
        yield* parser.push(decoder.decode());
        yield* parser.end();
        return;
      }
      totalBytes += value.byteLength;
      if (totalBytes > SSE_STREAM_LIMITS.MAX_TOTAL_BYTES) {
        yield* parser.fail("stream_budget_exceeded", false);
        return;
      }
      yield* parser.push(decoder.decode(value, { stream: true }));
      if (parser.finished) return;
    }
  } catch {
    if (signal.aborted) yield { type: "done", finishReason: "aborted" };
    else yield normalizedError("upstream_unavailable");
  } finally {
    signal.removeEventListener("abort", cancel);
    upstreamAbort.abort();
    try { await reader?.cancel(); } catch { /* Already closed/aborted. */ }
    reader?.releaseLock();
  }
}
