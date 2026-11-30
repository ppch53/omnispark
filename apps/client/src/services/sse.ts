import {
  NormalizedSseEventSchema,
  SSE_STREAM_LIMITS,
  WebCitationSchema,
  type NormalizedSseEvent,
  type OwnProviderView,
  type ProxyChatRequest,
} from "@omnispark/shared";
import {
  defaultDirectBaseUrl,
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
 * Direct-mode upstream streaming client (`routeMode === 'direct'`).
 * Security invariants (CONTRACT §1.2, §3.1 & GPT Blockers #3, #4, rev 6):
 * - Direct credential is strictly bound to `(userId, providerId, confirmedOrigin)`;
 *   refuses to send if target URL origin does not match `credential.confirmedOrigin`.
 * - In Web builds (`!isNativeTauri`), restricts direct requests strictly to `AUTHORIZED_WEB_DIRECT_ORIGINS`
 *   matching the production CSP `connect-src` allowlist (blocking unauthorized origins before `fetch`).
 * - Forces `redirect: "manual"` and rejects all 3xx / opaque redirects so custom headers
 *   (`Authorization`, `x-goog-api-key`, `x-api-key`) can NEVER leak cross-origin on redirect.
 * - Enforces `SSE_STREAM_LIMITS` per-event and cumulative byte budgets.
 * - Validates every upstream citation strictly through `WebCitationSchema` (SafeHttpUrlSchema).
 */
export async function* streamDirectUpstream(
  provider: OwnProviderView,
  credential: BoundDirectCredential,
  req: ProxyChatRequest,
  signal: AbortSignal,
  options?: { isNativeTauri?: boolean },
): AsyncGenerator<NormalizedSseEvent, void, unknown> {
  const requestId = `direct-${crypto.randomUUID()}`;
  const expectedOrigin = resolveProviderUpstreamOrigin(
    provider.kind,
    provider.baseUrl,
  );
  if (!expectedOrigin || expectedOrigin !== credential.confirmedOrigin) {
    yield {
      type: "error",
      code: "upstream_auth",
      message:
        "直连渠道地址已变更或未确认，请先在「设置 → 渠道管理」重新确认本机 API Key",
      retryable: false,
    };
    return;
  }

  const built = buildDirectHttpRequest(provider, credential.apiKey, req);
  let targetOrigin: string;
  try {
    targetOrigin = new URL(built.url).origin;
  } catch {
    yield {
      type: "error",
      code: "upstream_bad_request",
      message: "Invalid direct upstream URL",
      retryable: false,
    };
    return;
  }

  if (targetOrigin !== credential.confirmedOrigin) {
    yield {
      type: "error",
      code: "upstream_auth",
      message: "Target origin mismatch with confirmed direct credential",
      retryable: false,
    };
    return;
  }

  const enforceWebCspAllowlist = !(options?.isNativeTauri ?? false);
  if (enforceWebCspAllowlist && !isAuthorizedWebDirectOrigin(targetOrigin)) {
    yield {
      type: "error",
      code: "upstream_bad_request",
      message:
        "当前 Web 构建受 CSP 限制，直连模式仅支持官方上游域名（OpenAI / Gemini / Anthropic / OpenRouter）；自定义地址请使用 vps_proxy 模式",
      retryable: false,
    };
    return;
  }

  yield { type: "start", requestId, modelId: req.modelId };

  let resp: Response;
  try {
    resp = await fetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(built.body),
      redirect: "manual",
      credentials: "omit",
      signal,
    });
  } catch {
    if (signal.aborted) {
      yield { type: "done", finishReason: "aborted" };
      return;
    }
    yield {
      type: "error",
      code: "upstream_unavailable",
      message: "Direct upstream connection failed",
      retryable: true,
    };
    return;
  }

  // Block redirects so custom credential headers (`x-goog-api-key`, `x-api-key`, `Authorization`) are NEVER forwarded!
  if (
    resp.type === "opaqueredirect" ||
    (resp.status >= 300 && resp.status < 400)
  ) {
    yield {
      type: "error",
      code: "upstream_bad_request",
      message: "已拦截直连上游重定向以防止本机凭据跨源泄露",
      retryable: false,
    };
    return;
  }

  if (!resp.ok || !resp.body) {
    const code =
      resp.status === 401 || resp.status === 403
        ? "upstream_auth"
        : resp.status === 429
          ? "upstream_rate_limited"
          : resp.status >= 500
            ? "upstream_unavailable"
            : "upstream_bad_request";
    yield {
      type: "error",
      code,
      message: `Direct upstream returned HTTP ${resp.status}`,
      retryable: resp.status === 429 || resp.status >= 500,
    };
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let totalBytes = 0;

  try {
    while (true) {
      if (signal.aborted) {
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
          message: "Direct upstream stream exceeded cumulative byte budget",
          retryable: false,
        };
        return;
      }

      buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";

      for (const part of parts) {
        const dataLines = part
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (dataLines.length === 0) continue;
        const raw = dataLines.join("\n").trim();
        if (!raw || raw === "[DONE]") continue;
        if (
          new TextEncoder().encode(raw).byteLength >
          SSE_STREAM_LIMITS.MAX_EVENT_BYTES
        ) {
          yield {
            type: "error",
            code: "stream_budget_exceeded",
            message: "Direct upstream single event exceeded byte budget",
            retryable: false,
          };
          return;
        }
        try {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          for (const ev of mapRawDirectChunk(provider.kind, obj)) {
            yield ev;
          }
        } catch {
          // Ignore malformed keepalive fragments
        }
      }
    }
    yield { type: "done", finishReason: "stop" };
  } catch {
    if (signal.aborted) {
      yield { type: "done", finishReason: "aborted" };
      return;
    }
    yield {
      type: "error",
      code: "internal",
      message: "Direct stream interrupted",
      retryable: true,
    };
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore
    }
    reader.releaseLock();
  }
}

function buildDirectHttpRequest(
  provider: OwnProviderView,
  apiKey: string,
  req: ProxyChatRequest,
): { url: string; headers: Record<string, string>; body: unknown } {
  const cleanBase = (
    provider.baseUrl ?? defaultDirectBaseUrl(provider.kind)
  ).replace(/\/+$/, "");

  if (provider.kind === "gemini") {
    const url = `${cleanBase}/v1beta/models/${encodeURIComponent(req.modelId)}:streamGenerateContent?alt=sse`;
    const systemMsg = req.messages.find((m) => m.role === "system");
    const contents = req.messages
      .filter((m) => m.role !== "system")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
    return {
      url,
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: {
        ...(systemMsg
          ? { systemInstruction: { parts: [{ text: systemMsg.content }] } }
          : {}),
        contents,
      },
    };
  }

  if (provider.kind === "anthropic") {
    const systemMsg = req.messages.find((m) => m.role === "system");
    return {
      url: `${cleanBase}/v1/messages`,
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: {
        model: req.modelId,
        max_tokens: req.maxOutputTokens ?? 8192,
        stream: true,
        ...(systemMsg ? { system: systemMsg.content } : {}),
        messages: req.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({ role: m.role, content: m.content })),
      },
    };
  }

  return {
    url: `${cleanBase}/chat/completions`,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: {
      model: req.modelId,
      stream: true,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(req.reasoning ? { reasoning_effort: req.reasoning.effort } : {}),
    },
  };
}

function mapRawDirectChunk(
  kind: OwnProviderView["kind"],
  chunk: Record<string, unknown>,
): NormalizedSseEvent[] {
  const out: NormalizedSseEvent[] = [];
  if (kind === "gemini") {
    const candidates = chunk.candidates as
      | Array<Record<string, unknown>>
      | undefined;
    const first = candidates?.[0];
    const content = first?.content as
      | { parts?: Array<{ text?: string; thought?: boolean }> }
      | undefined;
    for (const part of content?.parts ?? []) {
      if (part.text) {
        out.push(
          part.thought
            ? { type: "reasoning_delta", text: part.text }
            : { type: "delta", text: part.text },
        );
      }
    }
    const grounding = first?.groundingMetadata as
      | { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> }
      | undefined;
    let validCitationIdx = 0;
    for (const gc of grounding?.groundingChunks ?? []) {
      const uri = gc.web?.uri;
      if (typeof uri !== "string") continue;
      let domain = gc.web?.title?.trim() ?? "";
      if (!domain) {
        try {
          domain = new URL(uri).hostname;
        } catch {
          continue;
        }
      }
      const checked = WebCitationSchema.safeParse({
        index: validCitationIdx + 1,
        title: (gc.web?.title?.trim() || uri).slice(0, 500),
        url: uri,
        domain: domain.slice(0, 255),
        snippet: "",
        fetchedExcerpt: null,
      });
      if (checked.success) {
        validCitationIdx += 1;
        out.push({ type: "citation", citation: checked.data });
      }
    }
    return out;
  }

  if (kind === "anthropic") {
    const delta = chunk.delta as
      | { type?: string; text?: string; thinking?: string }
      | undefined;
    if (delta?.type === "thinking_delta" && delta.thinking) {
      out.push({ type: "reasoning_delta", text: delta.thinking });
    } else if (delta?.text) {
      out.push({ type: "delta", text: delta.text });
    }
    return out;
  }

  const choices = chunk.choices as
    | Array<{
        delta?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
        };
      }>
    | undefined;
  const d = choices?.[0]?.delta;
  const reasoning = d?.reasoning_content ?? d?.reasoning;
  if (reasoning) out.push({ type: "reasoning_delta", text: reasoning });
  if (d?.content) out.push({ type: "delta", text: d.content });
  return out;
}
