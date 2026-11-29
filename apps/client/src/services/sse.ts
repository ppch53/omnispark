import {
  NormalizedSseEventSchema,
  SSE_STREAM_LIMITS,
  type NormalizedSseEvent,
  type OwnProviderView,
  type ProxyChatRequest,
} from "@omnispark/shared";

/**
 * Parses a server-normalized SSE ReadableStream (`data: <json>\n\n` + `: ping\n\n` comments),
 * enforcing SSE_STREAM_LIMITS (`MAX_EVENT_BYTES`, `MAX_TOTAL_BYTES`), supporting late `citation`
 * events prior to `done`, and honoring `AbortSignal`.
 */
export async function* parseNormalizedSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<NormalizedSseEvent, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let totalBytes = 0;
  let terminated = false;

  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (!terminated) {
      if (signal.aborted) {
        yield {
          type: "done",
          finishReason: "aborted",
        };
        return;
      }

      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > SSE_STREAM_LIMITS.MAX_TOTAL_BYTES) {
        yield {
          type: "error",
          code: "stream_budget_exceeded",
          message: "Upstream stream size limit exceeded",
          retryable: false,
        };
        return;
      }

      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > SSE_STREAM_LIMITS.MAX_EVENT_BYTES * 2) {
        yield {
          type: "error",
          code: "stream_budget_exceeded",
          message: "Single SSE event exceeded size budget",
          retryable: false,
        };
        return;
      }

      const normalizedBuf = buffer.replace(/\r\n/g, "\n");
      const blocks = normalizedBuf.split("\n\n");
      buffer = blocks.pop() ?? "";

      for (const block of blocks) {
        const event = parseSseEventBlock(block);
        if (!event) continue;
        yield event;
        if (event.type === "done" || event.type === "error") {
          terminated = true;
          break;
        }
      }
    }

    if (!terminated && buffer.trim()) {
      const tail = parseSseEventBlock(buffer.replace(/\r\n/g, "\n"));
      if (tail) {
        yield tail;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function parseSseEventBlock(block: string): NormalizedSseEvent | null {
  const lines = block.split("\n");
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      // `: ping` keepalive comment line — ignore
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;

  if (new TextEncoder().encode(payload).byteLength > SSE_STREAM_LIMITS.MAX_EVENT_BYTES) {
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
 * API key stays strictly on-device; supports OpenAI-compatible, Gemini (`x-goog-api-key` header, NEVER `?key=`),
 * Anthropic, and OpenRouter, normalizing into `NormalizedSseEvent`.
 */
export async function* streamDirectUpstream(
  provider: OwnProviderView,
  localApiKey: string,
  req: ProxyChatRequest,
  signal: AbortSignal,
): AsyncGenerator<NormalizedSseEvent, void, unknown> {
  const requestId = `direct-${crypto.randomUUID()}`;
  yield { type: "start", requestId, modelId: req.modelId };

  const built = buildDirectHttpRequest(provider, localApiKey, req);
  let resp: Response;
  try {
    resp = await fetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal,
    });
  } catch (err) {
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

  if (!resp.ok || !resp.body) {
    // Strictly sanitize error message without echoing raw upstream body or key prefixes!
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

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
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
    reader.releaseLock();
  }
}

function buildDirectHttpRequest(
  provider: OwnProviderView,
  apiKey: string,
  req: ProxyChatRequest,
): { url: string; headers: Record<string, string>; body: unknown } {
  const cleanBase = (provider.baseUrl ?? defaultBaseUrl(provider.kind)).replace(/\/+$/, "");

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

function defaultBaseUrl(kind: OwnProviderView["kind"]): string {
  switch (kind) {
    case "gemini":
      return "https://generativelanguage.googleapis.com";
    case "anthropic":
      return "https://api.anthropic.com";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "openai_compatible":
      return "https://api.openai.com/v1";
  }
}

function mapRawDirectChunk(
  kind: OwnProviderView["kind"],
  chunk: Record<string, unknown>,
): NormalizedSseEvent[] {
  const out: NormalizedSseEvent[] = [];
  if (kind === "gemini") {
    const candidates = chunk.candidates as Array<Record<string, unknown>> | undefined;
    const first = candidates?.[0];
    const content = first?.content as { parts?: Array<{ text?: string; thought?: boolean }> } | undefined;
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
    grounding?.groundingChunks?.forEach((gc, idx) => {
      if (gc.web?.uri && /^https?:\/\//i.test(gc.web.uri)) {
        out.push({
          type: "citation",
          citation: {
            index: idx + 1,
            title: gc.web.title || gc.web.uri,
            url: gc.web.uri,
            domain: gc.web.title || new URL(gc.web.uri).hostname,
            snippet: "",
            fetchedExcerpt: null,
          },
        });
      }
    });
    return out;
  }

  if (kind === "anthropic") {
    const delta = chunk.delta as { type?: string; text?: string; thinking?: string } | undefined;
    if (delta?.type === "thinking_delta" && delta.thinking) {
      out.push({ type: "reasoning_delta", text: delta.thinking });
    } else if (delta?.text) {
      out.push({ type: "delta", text: delta.text });
    }
    return out;
  }

  const choices = chunk.choices as
    | Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>
    | undefined;
  const d = choices?.[0]?.delta;
  const reasoning = d?.reasoning_content ?? d?.reasoning;
  if (reasoning) out.push({ type: "reasoning_delta", text: reasoning });
  if (d?.content) out.push({ type: "delta", text: d.content });
  return out;
}
