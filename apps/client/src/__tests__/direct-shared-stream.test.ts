import {
  SSE_STREAM_LIMITS, type NormalizedSseEvent, type OwnProviderView, type ProviderKind,
  type ProxyChatRequest,
} from "@omnispark/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultDirectBaseUrl } from "../lib/local-vault.js";
import { streamDirectUpstream } from "../services/sse.js";

const key = "synthetic-direct-secret";
const request: ProxyChatRequest = {
  providerId: "direct", modelId: "model", temperature: 0.2, maxOutputTokens: 8192,
  reasoning: { effort: "medium" }, enableNativeWebSearch: true,
  messages: [
    { role: "system", content: "System A", attachmentIds: [] },
    { role: "system", content: "System B", attachmentIds: [] },
    { role: "user", content: "你好", attachmentIds: [] },
  ],
};
function provider(kind: ProviderKind, baseUrl: string | null = null): OwnProviderView {
  return {
    id: "direct", name: "Direct", kind, baseUrl, routeMode: "direct", isShared: false,
    models: [], hasApiKey: false, apiKeyHint: null, sharedWithMembers: false,
    sharedModelIds: [], updatedAt: 1,
  };
}
function body(chunks: string[], cancel = vi.fn()) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    }, cancel,
  });
}
async function collect(stream: AsyncIterable<NormalizedSseEvent>) {
  const events: NormalizedSseEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
function run(p: OwnProviderView, signal = new AbortController().signal, native = false) {
  return streamDirectUpstream(p, { apiKey: key, confirmedOrigin: new URL(p.baseUrl ?? defaultDirectBaseUrl(p.kind)).origin }, request, signal, { isNativeTauri: native });
}
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\r\n\r\n`;
const citation = "https://example.com/source";
const openAiFrames = [
  frame({ choices: [{ delta: { reasoning_content: "thinking", content: "answer" }, finish_reason: "stop" }], citations: ["javascript:alert(1)", citation] }),
  frame({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } } }),
  "data: [DONE]\r\n\r\n",
];
const frames: Record<ProviderKind, string[]> = {
  openai_compatible: openAiFrames, openrouter: openAiFrames,
  anthropic: [
    frame({ type: "message_start", message: { usage: { input_tokens: 8 } } }),
    frame({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "thinking" } }),
    frame({ type: "content_block_delta", delta: { type: "text_delta", text: "answer" } }),
    frame({ type: "content_block_delta", delta: { type: "citations_delta", citation: { url: "javascript:alert(1)" } } }),
    frame({ type: "content_block_delta", delta: { type: "citations_delta", citation: { url: citation, title: "Source" } } }),
    frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
    frame({ type: "message_stop" }),
  ],
  gemini: [
    frame({ candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "answer" }] }, finishReason: "STOP" }] }),
    frame({ candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: "data:text/html,bad" } }, { web: { uri: citation, title: "Source" } }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2 } }),
  ],
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("M3 shared LLM direct adapters", () => {
  it.each(Object.keys(frames) as ProviderKind[])("builds and parses %s reasoning/usage/safe citations with one terminal event", async (kind) => {
    const serialized = frames[kind].join("");
    // Every CRLF boundary is split across network chunks.
    const fetchMock = vi.fn(async () => new Response(body(serialized.split(/(?<=\r)/))));
    vi.stubGlobal("fetch", fetchMock);
    const events = await collect(run(provider(kind)));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
    const sent = JSON.parse(init.body as string);
    const headers = new Headers(init.headers);
    expect(headers.get("Accept")).toBe("text/event-stream");
    if (kind === "gemini") {
      expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/model:streamGenerateContent?alt=sse");
      expect(headers.get("x-goog-api-key")).toBe(key);
      expect(new URL(url).searchParams.has("key")).toBe(false);
      expect(sent.generationConfig).toMatchObject({ maxOutputTokens: 8192, thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 } });
      expect(sent.tools).toEqual([{ google_search: {} }]);
      expect(sent.systemInstruction.parts[0].text).toBe("System A\n\nSystem B");
    } else if (kind === "anthropic") {
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      expect(headers.get("x-api-key")).toBe(key);
      expect(sent).toMatchObject({ max_tokens: 8192, thinking: { type: "enabled", budget_tokens: 4096 }, system: "System A\n\nSystem B" });
      expect(sent.temperature).toBeUndefined();
    } else {
      expect(headers.get("Authorization")).toBe(`Bearer ${key}`);
      if (kind === "openrouter") expect(sent).toMatchObject({ reasoning: { effort: "medium" }, plugins: [{ id: "web" }], max_tokens: 8192 });
      else expect(sent).toMatchObject({ reasoning_effort: "medium", max_completion_tokens: 8192 });
    }
    expect(events[0]?.type).toBe("start");
    expect(events).toContainEqual({ type: "reasoning_delta", text: "thinking" });
    expect(events).toContainEqual({ type: "delta", text: "answer" });
    expect(events.filter((e) => e.type === "citation")).toEqual([expect.objectContaining({ citation: expect.objectContaining({ url: citation }) })]);
    expect(events.filter((e) => e.type === "usage")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(events.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
  });

  it.each(["https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta", "https://generativelanguage.googleapis.com/v1alpha"])("accepts Gemini base %s without duplicating its version", async (base) => {
    const fetchMock = vi.fn(async () => new Response(body(frames.gemini)));
    vi.stubGlobal("fetch", fetchMock);
    await collect(run(provider("gemini", base)));
    const url = String((fetchMock.mock.calls[0] as unknown as [string])[0]);
    expect(url).not.toContain("/v1beta/v1beta");
    expect(url).toContain(base.endsWith("v1alpha") ? "/v1alpha/models/" : "/v1beta/models/");
    expect(url).not.toContain(key);
  });

  it("blocks unlisted Web origins but permits an origin-bound native endpoint", async () => {
    const fetchMock = vi.fn(async () => new Response(body(openAiFrames)));
    vi.stubGlobal("fetch", fetchMock);
    const p = provider("openai_compatible", "https://custom.example.com/v1");
    expect((await collect(run(p))).at(-1)).toMatchObject({ type: "error", code: "upstream_bad_request" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await collect(run(p, undefined, true))).at(-1)?.type).toBe("done");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 429, 500])("maps HTTP %s without exposing upstream response secrets", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(key, { status })));
    const events = await collect(run(provider("openai_compatible")));
    expect(events.at(-1)?.type).toBe("error");
    expect(JSON.stringify(events)).not.toContain(key);
  });

  it.each(["data: {broken-secret\n\n", frame({ choices: [{ delta: { content: "incomplete" } }] })])("ends malformed/truncated upstream streams with a safe error", async (input) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body([input]))));
    const events = await collect(run(provider("openai_compatible")));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "upstream_unavailable" });
    expect(JSON.stringify(events)).not.toContain("broken-secret");
    expect(events.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
  });

  it("enforces per-event and cumulative byte budgets", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body([`data: ${"x".repeat(SSE_STREAM_LIMITS.MAX_EVENT_BYTES + 1)}\n\n`]))));
    expect((await collect(run(provider("openai_compatible")))).at(-1)).toMatchObject({ type: "error", code: "stream_budget_exceeded" });
    const comment = `:${"a".repeat(65530)}\n\n`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body(Array(257).fill(comment)))));
    expect((await collect(run(provider("openai_compatible")))).at(-1)).toMatchObject({ type: "error", code: "stream_budget_exceeded" });
  });

  it("aborts an idle read promptly and releases its reader/upstream signal", async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({ cancel })));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const stream = run(provider("openai_compatible"), controller.signal);
    await stream.next();
    const pending = stream.next();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();
    expect((await pending).value).toEqual({ type: "done", finishReason: "aborted" });
    await stream.next();
    expect(cancel).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(init?.signal?.aborted).toBe(true);
  });

  it("aborts upstream when the consumer stops early and skips fetch for pre-aborted calls", async () => {
    const cancel = vi.fn();
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "answer" } }] }))); }, cancel,
    })));
    vi.stubGlobal("fetch", fetchMock);
    const stream = run(provider("openai_compatible"));
    await stream.next(); await stream.next(); await stream.return();
    expect(cancel).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(init?.signal?.aborted).toBe(true);
    fetchMock.mockClear();
    const controller = new AbortController(); controller.abort();
    expect(await collect(run(provider("openai_compatible"), controller.signal))).toEqual([{ type: "done", finishReason: "aborted" }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
