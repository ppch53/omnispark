import { describe, expect, it } from "vitest";
import { NormalizedSseEventSchema } from "../../api.js";
import type { NormalizedSseEvent } from "../../api.js";
import type { ProviderKind } from "../../domain.js";
import { parseUpstreamStream } from "../index.js";
import type { UpstreamStreamParser } from "../index.js";

function validateAll(events: NormalizedSseEvent[]): NormalizedSseEvent[] {
  for (const ev of events) {
    const r = NormalizedSseEventSchema.safeParse(ev);
    expect(r.success, JSON.stringify(ev)).toBe(true);
  }
  return events;
}

function feedWhole(kind: ProviderKind, text: string): NormalizedSseEvent[] {
  const p = parseUpstreamStream(kind);
  return validateAll([...p.push(text), ...p.end()]);
}

function feedChars(kind: ProviderKind, text: string): NormalizedSseEvent[] {
  const p = parseUpstreamStream(kind);
  const out: NormalizedSseEvent[] = [];
  for (const ch of text) {
    out.push(...p.push(ch));
  }
  out.push(...p.end());
  return validateAll(out);
}

function feedRandomSplits(kind: ProviderKind, text: string): NormalizedSseEvent[] {
  const p = parseUpstreamStream(kind);
  const out: NormalizedSseEvent[] = [];
  let i = 0;
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  while (i < text.length) {
    const len = 1 + Math.floor(rand() * 17);
    out.push(...p.push(text.slice(i, i + len)));
    i += len;
  }
  out.push(...p.end());
  return validateAll(out);
}

function types(events: NormalizedSseEvent[]): string[] {
  return events.map((e) => e.type);
}

function texts(events: NormalizedSseEvent[], type: "delta" | "reasoning_delta"): string {
  return events
    .filter((e) => e.type === type)
    .map((e) => (e as { text: string }).text)
    .join("");
}

function terminals(events: NormalizedSseEvent[]): NormalizedSseEvent[] {
  return events.filter((e) => e.type === "done" || e.type === "error");
}

/* ---------------- OpenAI-compatible fixtures ---------------- */

const OAI_BASIC =
  'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n' +
  'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\n' +
  'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":2},"prompt_tokens_details":{"cached_tokens":3}}}\n\n' +
  "data: [DONE]\n\n";

describe("openai_compatible stream", () => {
  it("parses basic stream whole, char-by-char and random splits", () => {
    for (const events of [
      feedWhole("openai_compatible", OAI_BASIC),
      feedChars("openai_compatible", OAI_BASIC),
      feedRandomSplits("openai_compatible", OAI_BASIC),
    ]) {
      expect(texts(events, "delta")).toBe("Hello world");
      const usageEvents = events.filter((e) => e.type === "usage");
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]).toMatchObject({
        promptTokens: 10,
        completionTokens: 5,
        reasoningTokens: 2,
        cachedPromptTokens: 3,
      });
      // usage immediately before done
      const ui = events.indexOf(usageEvents[0]);
      expect(events[ui + 1]).toMatchObject({ type: "done", finishReason: "stop" });
      expect(events[ui + 1]).toEqual(events[events.length - 1]);
      expect(terminals(events)).toHaveLength(1);
    }
  });

  it("handles CRLF variants and comment lines", () => {
    const text =
      ": OPENROUTER PROCESSING\r\n\r\n" +
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\r\n\r\n' +
      ": ping\n\n" +
      "data: [DONE]\r\n\r\n";
    const events = feedWhole("openai_compatible", text);
    expect(texts(events, "delta")).toBe("hi");
    expect(terminals(events)).toHaveLength(1);
  });

  it("handles multi-line data JSON", () => {
    const json = '{"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}';
    const half = Math.floor(json.length / 2);
    const text =
      `data: ${json.slice(0, half)}\ndata: ${json.slice(half)}\n\n` +
      "data: [DONE]\n\n";
    const events = feedWhole("openai_compatible", text);
    expect(texts(events, "delta")).toBe("x");
  });

  it("done emitted at end() when finish recorded but no [DONE]", () => {
    const text = 'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"length"}]}\n\n';
    const events = feedWhole("openai_compatible", text);
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "length" });
  });

  it("EOF without finish => upstream_unavailable retryable", () => {
    const events = feedWhole(
      "openai_compatible",
      'data: {"choices":[{"delta":{"content":"x"}}]}\n\n',
    );
    const last = events[events.length - 1];
    expect(last).toEqual({
      type: "error",
      code: "upstream_unavailable",
      message: "Upstream service is unavailable",
      retryable: true,
    });
  });

  it("malformed JSON => upstream_unavailable terminal", () => {
    const events = feedWhole("openai_compatible", "data: {not json\n\n");
    expect(terminals(events)).toHaveLength(1);
    expect(terminals(events)[0]).toMatchObject({
      type: "error",
      code: "upstream_unavailable",
      retryable: true,
    });
  });

  it("mid-stream error object maps numeric codes", () => {
    for (const [code, expected] of [
      [401, "upstream_auth"],
      [402, "quota_exceeded"],
      [408, "timeout"],
      [429, "upstream_rate_limited"],
      [400, "upstream_bad_request"],
      [500, "upstream_unavailable"],
    ] as const) {
      const events = feedWhole(
        "openrouter",
        `data: {"error":{"code":${code},"message":"secret key sk-test-LEAK123456789"}}\n\n`,
      );
      const term = terminals(events);
      expect(term).toHaveLength(1);
      expect(term[0]).toMatchObject({ type: "error", code: expected });
      expect(JSON.stringify(term[0])).not.toContain("sk-test-LEAK123456789");
    }
  });

  it("reasoning_content becomes reasoning_delta", () => {
    const events = feedWhole(
      "openai_compatible",
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
    expect(texts(events, "reasoning_delta")).toBe("think");
    expect(texts(events, "delta")).toBe("answer");
  });

  it("collects url_citation annotations and dedupes top-level citations", () => {
    const events = feedWhole(
      "openrouter",
      'data: {"choices":[{"delta":{"annotations":[{"type":"url_citation","url_citation":{"url":"https://a.com/x","title":"A","content":"snip"}}]}}]}\n\n' +
        'data: {"citations":["https://a.com/x","https://b.com/"],"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
    const citations = events.filter((e) => e.type === "citation");
    expect(citations).toHaveLength(2);
    const c0 = (citations[0] as { citation: { index: number; url: string; title: string; snippet: string } }).citation;
    expect(c0.index).toBe(1);
    expect(c0.url).toBe("https://a.com/x");
    expect(c0.title).toBe("A");
    expect(c0.snippet).toBe("snip");
    const c1 = (citations[1] as { citation: { index: number; url: string; domain: string } }).citation;
    expect(c1.index).toBe(2);
    expect(c1.url).toBe("https://b.com/");
    expect(c1.domain).toBe("b.com");
  });

  it("skips invalid (non-http) citation urls silently", () => {
    const events = feedWhole(
      "openrouter",
      'data: {"citations":["javascript:alert(1)","https://ok.com/"],"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
    const citations = events.filter((e) => e.type === "citation");
    expect(citations).toHaveLength(1);
  });

  it("ignores events after terminal", () => {
    const p = parseUpstreamStream("openai_compatible");
    const first = p.push(
      'data: {"choices":[{"delta":{"content":"a"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    expect(first[first.length - 1].type).toBe("done");
    expect(p.push('data: {"choices":[{"delta":{"content":"b"}}]}\n\n')).toEqual([]);
    expect(p.end()).toEqual([]);
    expect(p.finished).toBe(true);
  });

  it("fail() after done returns []", () => {
    const p = parseUpstreamStream("openai_compatible");
    p.push("data: [DONE]\n\n");
    expect(p.fail("aborted")).toEqual([]);
  });

  it("fail() before any terminal emits terminal error once", () => {
    const p = parseUpstreamStream("openai_compatible");
    const ev = p.fail("aborted");
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "error", code: "aborted" });
    expect(p.push("data: x\n\n")).toEqual([]);
    expect(p.end()).toEqual([]);
  });

  it("empty deltas are not emitted", () => {
    const events = feedWhole(
      "openai_compatible",
      'data: {"choices":[{"delta":{"content":""}}]}\n\n' +
        'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n' +
        "data: [DONE]\n\n",
    );
    expect(events.filter((e) => e.type === "delta")).toHaveLength(1);
  });
});

describe("think tag normalization", () => {
  const finishAndDone =
    'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

  it("routes leading <think> content to reasoning_delta", () => {
    const text =
      'data: {"choices":[{"delta":{"content":"<think>deep thought</think>\\nanswer"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":" more"},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n";
    for (const events of [
      feedWhole("openai_compatible", text),
      feedChars("openai_compatible", text),
      feedRandomSplits("openai_compatible", text),
    ]) {
      expect(texts(events, "reasoning_delta")).toBe("deep thought");
      expect(texts(events, "delta")).toBe("answer more");
    }
  });

  it("handles think tags split across small chunks", () => {
    const text =
      'data: {"choices":[{"delta":{"content":"<th"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"ink>abc</th"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"ink>"}}]}\n\n' +
      finishAndDone;
    for (const events of [
      feedWhole("openai_compatible", text),
      feedChars("openai_compatible", text),
    ]) {
      expect(texts(events, "reasoning_delta")).toBe("abc");
      expect(texts(events, "delta")).toBe("answer");
    }
  });

  it("ignores leading whitespace before <think>", () => {
    const text =
      'data: {"choices":[{"delta":{"content":"  \\n<think>abc</think>\\n\\nreal"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n";
    const events = feedWhole("openai_compatible", text);
    expect(texts(events, "reasoning_delta")).toBe("abc");
    expect(texts(events, "delta")).toBe("\nreal");
  });

  it("flushes buffered partial think prefix when [DONE] arrives", () => {
    const events = feedWhole(
      "openai_compatible",
      'data: {"choices":[{"delta":{"content":"<"}}]}\n\ndata: [DONE]\n\n',
    );
    expect(texts(events, "delta")).toBe("<");
    expect(events[events.length - 1].type).toBe("done");
  });

  it("flushes unterminated thinking text without loss when [DONE] arrives", () => {
    const events = feedWhole(
      "openai_compatible",
      'data: {"choices":[{"delta":{"content":"<think>abc</thi"}}]}\n\ndata: [DONE]\n\n',
    );
    expect(texts(events, "reasoning_delta")).toBe("abc</thi");
    expect(events[events.length - 1].type).toBe("done");
  });

  it("literal <think> not at start stays plain text", () => {
    const text =
      'data: {"choices":[{"delta":{"content":"look at <think> tag"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":" end"},"finish_reason":"stop"}]}\n\n' +
      "data: [DONE]\n\n";
    for (const events of [
      feedWhole("openai_compatible", text),
      feedChars("openai_compatible", text),
    ]) {
      expect(texts(events, "reasoning_delta")).toBe("");
      expect(texts(events, "delta")).toBe("look at <think> tag end");
    }
  });
});

/* ---------------- Anthropic fixtures ---------------- */

const ANT_BASIC =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":4}}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n' +
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n';

describe("anthropic stream", () => {
  it("parses basic stream whole and char-by-char", () => {
    for (const events of [
      feedWhole("anthropic", ANT_BASIC),
      feedChars("anthropic", ANT_BASIC),
      feedRandomSplits("anthropic", ANT_BASIC),
    ]) {
      expect(texts(events, "delta")).toBe("hi");
      const usage = events.filter((e) => e.type === "usage");
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({
        promptTokens: 20,
        completionTokens: 7,
        cachedPromptTokens: 4,
      });
      const ui = events.indexOf(usage[0]);
      expect(events[ui + 1]).toEqual({ type: "done", finishReason: "stop" });
      expect(terminals(events)).toHaveLength(1);
    }
  });

  it("thinking_delta becomes reasoning_delta, ping ignored", () => {
    const events = feedWhole(
      "anthropic",
      "event: ping\ndata: {\"type\":\"ping\"}\n\n" +
        'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":3}}\n\n' +
        'data: {"type":"message_stop"}\n\n',
    );
    expect(texts(events, "reasoning_delta")).toBe("hmm");
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "length" });
  });

  it("web_search_tool_result and citations_delta produce citations", () => {
    const events = feedWhole(
      "anthropic",
      'data: {"type":"content_block_start","content_block":{"type":"web_search_tool_result","content":[{"type":"web_search_result","url":"https://a.com/","title":"A"},{"type":"web_search_result","url":"https://b.com/","title":"B"}]}}\n\n' +
        'data: {"type":"content_block_delta","delta":{"type":"citations_delta","citation":{"url":"https://a.com/","title":"A2","cited_text":"quoted"}}}\n\n' +
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'data: {"type":"message_stop"}\n\n',
    );
    const citations = events.filter((e) => e.type === "citation");
    // second a.com citation deduped
    expect(citations).toHaveLength(2);
  });

  it("error event maps anthropic error types", () => {
    const cases: Array<[string, string, string?]> = [
      ["overloaded_error", "upstream_unavailable"],
      ["rate_limit_error", "upstream_rate_limited"],
      ["authentication_error", "upstream_auth"],
      ["request_too_large", "context_length_exceeded"],
      ["invalid_request_error", "context_length_exceeded", "prompt is too long"],
      ["invalid_request_error", "upstream_bad_request", "bad input"],
      ["not_found_error", "upstream_bad_request"],
    ];
    for (const [etype, expected, msg] of cases) {
      const events = feedWhole(
        "anthropic",
        `data: {"type":"error","error":{"type":"${etype}","message":"${msg ?? "x"}"}}\n\n`,
      );
      const term = terminals(events);
      expect(term).toHaveLength(1);
      expect(term[0]).toMatchObject({ type: "error", code: expected });
    }
  });

  it("EOF without message_stop => upstream_unavailable", () => {
    const events = feedWhole(
      "anthropic",
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n',
    );
    expect(events[events.length - 1]).toMatchObject({
      type: "error",
      code: "upstream_unavailable",
    });
  });
});

/* ---------------- Gemini fixtures ---------------- */

const GEM_BASIC =
  'data: {"candidates":[{"content":{"parts":[{"text":"Hello"}],"role":"model"}}]}\n\n' +
  'data: {"candidates":[{"content":{"parts":[{"text":" world"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":11,"candidatesTokenCount":6,"thoughtsTokenCount":2,"cachedContentTokenCount":1}}\n\n';

describe("gemini stream", () => {
  it("parses basic stream; done at end() with usage before it", () => {
    for (const events of [
      feedWhole("gemini", GEM_BASIC),
      feedChars("gemini", GEM_BASIC),
      feedRandomSplits("gemini", GEM_BASIC),
    ]) {
      expect(texts(events, "delta")).toBe("Hello world");
      const usage = events.filter((e) => e.type === "usage");
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({
        promptTokens: 11,
        completionTokens: 6,
        reasoningTokens: 2,
        cachedPromptTokens: 1,
      });
      const ui = events.indexOf(usage[0]);
      expect(events[ui + 1]).toEqual({ type: "done", finishReason: "stop" });
      expect(events[ui + 1]).toEqual(events[events.length - 1]);
      expect(terminals(events)).toHaveLength(1);
    }
  });

  it("thought parts become reasoning_delta", () => {
    const events = feedWhole(
      "gemini",
      'data: {"candidates":[{"content":{"parts":[{"text":"thinking","thought":true},{"text":"answer"}],"role":"model"},"finishReason":"STOP"}]}\n\n',
    );
    expect(texts(events, "reasoning_delta")).toBe("thinking");
    expect(texts(events, "delta")).toBe("answer");
  });

  it("final-chunk groundingMetadata citations precede done, domain=title, dedupe by url", () => {
    const events = feedWhole(
      "gemini",
      'data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://a.com/","title":"A site"}},{"web":{"uri":"https://a.com/","title":"A site"}},{"web":{"uri":"https://noname.com/"}}]}}]}\n\n' +
        'data: {"candidates":[{"content":{"parts":[{"text":"y"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1}}\n\n',
    );
    const citations = events.filter((e) => e.type === "citation");
    expect(citations).toHaveLength(2);
    const c0 = (citations[0] as { citation: { domain: string; title: string; index: number } }).citation;
    expect(c0.domain).toBe("A site");
    expect(c0.title).toBe("A site");
    expect(c0.index).toBe(1);
    const c1 = (citations[1] as { citation: { domain: string; index: number } }).citation;
    expect(c1.domain).toBe("noname.com");
    expect(c1.index).toBe(2);
    // citations come before done
    const doneIdx = events.findIndex((e) => e.type === "done");
    expect(events.indexOf(citations[1])).toBeLessThan(doneIdx);
  });

  it("finishReason mapping", () => {
    for (const [fr, expected] of [
      ["MAX_TOKENS", "length"],
      ["SAFETY", "content_filter"],
      ["RECITATION", "content_filter"],
      ["OTHER_WEIRD", "other"],
    ] as const) {
      const events = feedWhole(
        "gemini",
        `data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"${fr}"}]}\n\n`,
      );
      expect(events[events.length - 1]).toEqual({ type: "done", finishReason: expected });
    }
  });

  it("promptFeedback blockReason records content_filter", () => {
    const events = feedWhole(
      "gemini",
      'data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n',
    );
    expect(events[events.length - 1]).toEqual({ type: "done", finishReason: "content_filter" });
  });

  it("top-level error object maps numeric code", () => {
    const events = feedWhole(
      "gemini",
      'data: {"error":{"code":429,"message":"leak sk-test-LEAK123456789"}}\n\n',
    );
    const term = terminals(events);
    expect(term[0]).toMatchObject({ type: "error", code: "upstream_rate_limited" });
    expect(JSON.stringify(term[0])).not.toContain("sk-test-LEAK123456789");
  });

  it("EOF without finish => upstream_unavailable", () => {
    const events = feedWhole(
      "gemini",
      'data: {"candidates":[{"content":{"parts":[{"text":"x"}]}}]}\n\n',
    );
    expect(events[events.length - 1]).toMatchObject({
      type: "error",
      code: "upstream_unavailable",
      retryable: true,
    });
  });
});

describe("stream invariants", () => {
  it("oversize event => exact stream_budget_exceeded error", () => {
    const p = parseUpstreamStream("openai_compatible", { maxEventBytes: 64 });
    const big = `data: {"choices":[{"delta":{"content":"${"x".repeat(500)}"}}]}\n\n`;
    const events = validateAll(p.push(big));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "error",
      code: "stream_budget_exceeded",
      message: "Upstream stream size limit exceeded",
      retryable: false,
    });
    expect(p.finished).toBe(true);
    expect(p.end()).toEqual([]);
  });

  it("usage emitted at most once and never before error", () => {
    const p: UpstreamStreamParser = parseUpstreamStream("openai_compatible");
    p.push('data: {"usage":{"prompt_tokens":1,"completion_tokens":1},"choices":[]}\n\n');
    const err = p.fail("internal");
    expect(err.filter((e) => e.type === "usage")).toHaveLength(0);
    expect(err[0]).toMatchObject({ type: "error", code: "internal" });
  });
});
