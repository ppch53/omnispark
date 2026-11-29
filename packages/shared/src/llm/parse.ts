import {
  NormalizedSseEventSchema,
  type NormalizedSseErrorCode,
  type NormalizedSseEvent,
  type SseFinishReason,
} from "../api.js";
import { WebCitationSchema, type ProviderKind } from "../domain.js";
import { SSE_STREAM_LIMITS } from "../common.js";
import { createSseDecoder, SseEventTooLargeError, type SseMessage } from "./sse.js";
import { normalizedError } from "./errors.js";

export interface UpstreamStreamParser {
  push(chunk: string): NormalizedSseEvent[];
  end(): NormalizedSseEvent[];
  fail(code: NormalizedSseErrorCode, retryable?: boolean): NormalizedSseEvent[];
  readonly finished: boolean;
}

const STREAM_BUDGET_ERROR: NormalizedSseEvent = {
  type: "error",
  code: "stream_budget_exceeded",
  message: "Upstream stream size limit exceeded",
  retryable: false,
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function mapNumericUpstreamErrorCode(code: unknown): NormalizedSseErrorCode {
  const c = typeof code === "string" ? Number(code) : code;
  if (c === 401 || c === 403) return "upstream_auth";
  if (c === 402) return "quota_exceeded";
  if (c === 408) return "timeout";
  if (c === 429) return "upstream_rate_limited";
  if (c === 400 || c === 404 || c === 422) return "upstream_bad_request";
  return "upstream_unavailable";
}

/** Routes leading `<think>...</think>` content to reasoning events. */
class ThinkTagFilter {
  private state: "pending" | "thinking" | "normal" = "pending";
  private buf = "";
  private skipNewline = false;

  feed(text: string, out: NormalizedSseEvent[]): void {
    this.buf += text;
    this.process(out, false);
  }

  flush(out: NormalizedSseEvent[]): void {
    this.process(out, true);
    if (this.buf) {
      this.emitAll(out, this.buf);
      this.buf = "";
    }
  }

  private emitAll(out: NormalizedSseEvent[], text: string): void {
    if (!text) return;
    if (this.state === "thinking") {
      out.push({ type: "reasoning_delta", text });
    } else {
      out.push({ type: "delta", text });
    }
  }

  private process(out: NormalizedSseEvent[], final: boolean): void {
    const CLOSE = "</think>";
    for (;;) {
      if (this.buf.length === 0) return;
      if (this.state === "normal") {
        if (this.skipNewline) {
          if (this.buf.startsWith("\r\n")) this.buf = this.buf.slice(2);
          else if (this.buf[0] === "\n" || this.buf[0] === "\r") {
            this.buf = this.buf.slice(1);
          }
          this.skipNewline = false;
          continue;
        }
        this.emitAll(out, this.buf);
        this.buf = "";
        return;
      }
      if (this.state === "pending") {
        const stripped = this.buf.replace(/^\s+/, "");
        if (stripped.length === 0) {
          if (final) {
            this.state = "normal";
            this.emitAll(out, this.buf);
            this.buf = "";
          }
          return;
        }
        if ("<think>".startsWith(stripped) && stripped.length < "<think>".length) {
          if (final) {
            this.state = "normal";
            this.emitAll(out, this.buf);
            this.buf = "";
          }
          return;
        }
        if (stripped.startsWith("<think>")) {
          const idx = this.buf.indexOf("<think>");
          this.buf = this.buf.slice(idx + "<think>".length);
          this.state = "thinking";
          continue;
        }
        this.state = "normal";
        continue;
      }
      // thinking
      const idx = this.buf.indexOf(CLOSE);
      if (idx >= 0) {
        const before = this.buf.slice(0, idx);
        if (before) out.push({ type: "reasoning_delta", text: before });
        this.buf = this.buf.slice(idx + CLOSE.length);
        this.state = "normal";
        this.skipNewline = true;
        continue;
      }
      let keep = 0;
      const maxKeep = Math.min(CLOSE.length - 1, this.buf.length);
      for (let len = maxKeep; len > 0; len--) {
        if (CLOSE.startsWith(this.buf.slice(this.buf.length - len))) {
          keep = len;
          break;
        }
      }
      const emitPart = this.buf.slice(0, this.buf.length - keep);
      if (emitPart) out.push({ type: "reasoning_delta", text: emitPart });
      this.buf = this.buf.slice(this.buf.length - keep);
      if (final && this.buf) {
        out.push({ type: "reasoning_delta", text: this.buf });
        this.buf = "";
      }
      return;
    }
  }
}

export function parseUpstreamStream(
  kind: ProviderKind,
  opts?: { maxEventBytes?: number },
): UpstreamStreamParser {
  const decoder = createSseDecoder({
    maxEventBytes: opts?.maxEventBytes ?? SSE_STREAM_LIMITS.MAX_EVENT_BYTES,
  });

  let finished = false;
  let finishReason: SseFinishReason | null = null;
  let usagePrompt: number | undefined;
  let usageCompletion: number | undefined;
  let usageReasoning: number | undefined;
  let usageCached: number | undefined;

  const seenCitationUrls = new Set<string>();
  let citationCount = 0;
  const thinkFilter =
    kind === "openai_compatible" || kind === "openrouter"
      ? new ThinkTagFilter()
      : null;

  function terminalError(out: NormalizedSseEvent[], ev: NormalizedSseEvent): void {
    if (finished) return;
    finished = true;
    out.push(ev);
  }

  function buildUsageEvent(): NormalizedSseEvent {
    const ev: {
      type: "usage";
      promptTokens: number;
      completionTokens: number;
      reasoningTokens?: number;
      cachedPromptTokens?: number;
    } = {
      type: "usage",
      promptTokens: usagePrompt ?? 0,
      completionTokens: usageCompletion ?? 0,
    };
    if (usageReasoning !== undefined) ev.reasoningTokens = usageReasoning;
    if (usageCached !== undefined) ev.cachedPromptTokens = usageCached;
    return ev;
  }

  function terminalDone(out: NormalizedSseEvent[]): void {
    if (finished) return;
    finished = true;
    if (thinkFilter) {
      thinkFilter.flush(out);
    }
    if (usagePrompt !== undefined || usageCompletion !== undefined) {
      const usageEv = buildUsageEvent();
      if (NormalizedSseEventSchema.safeParse(usageEv).success) {
        out.push(usageEv);
      }
    }
    out.push({ type: "done", finishReason: finishReason ?? "other" });
  }

  function addCitation(
    out: NormalizedSseEvent[],
    input: { url?: unknown; title?: unknown; snippet?: unknown; domain?: string },
  ): void {
    const url = str(input.url)?.trim();
    if (!url || seenCitationUrls.has(url)) return;
    seenCitationUrls.add(url);
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
    } catch {
      // invalid URL; schema validation below will drop it
    }
    let domain = (input.domain ?? "").trim() || hostname;
    if (domain.length > 255) domain = domain.slice(0, 255);
    let title = str(input.title)?.trim() || domain;
    if (title.length > 500) title = title.slice(0, 500);
    let snippet = str(input.snippet) ?? "";
    if (snippet.length > 2000) snippet = snippet.slice(0, 2000);
    const candidate = {
      index: citationCount + 1,
      title,
      url,
      domain,
      snippet,
      fetchedExcerpt: null,
    };
    const parsed = WebCitationSchema.safeParse(candidate);
    if (!parsed.success) return;
    citationCount += 1;
    out.push({ type: "citation", citation: parsed.data });
  }

  function recordFinish(reason: SseFinishReason): void {
    finishReason = reason;
  }

  function mapOpenAiFinish(reason: unknown): SseFinishReason {
    if (reason === "stop") return "stop";
    if (reason === "length") return "length";
    if (reason === "content_filter") return "content_filter";
    return "other";
  }

  function processOpenAiLike(msg: SseMessage, out: NormalizedSseEvent[]): void {
    const data = msg.data;
    if (data === "[DONE]") {
      terminalDone(out);
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      terminalError(out, normalizedError("upstream_unavailable", true));
      return;
    }
    if (!isObject(json)) return;
    if (isObject(json.error)) {
      terminalError(
        out,
        normalizedError(mapNumericUpstreamErrorCode(json.error.code)),
      );
      return;
    }
    const usage = json.usage;
    if (isObject(usage)) {
      const p = num(usage.prompt_tokens);
      const c = num(usage.completion_tokens);
      if (p !== undefined) usagePrompt = p;
      if (c !== undefined) usageCompletion = c;
      const details = usage.completion_tokens_details;
      if (isObject(details)) {
        const r = num(details.reasoning_tokens);
        if (r !== undefined) usageReasoning = r;
      }
      const promptDetails = usage.prompt_tokens_details;
      if (isObject(promptDetails)) {
        const cached = num(promptDetails.cached_tokens);
        if (cached !== undefined) usageCached = cached;
      }
    }
    // Perplexity-style top-level citations array
    if (Array.isArray(json.citations)) {
      for (const c of json.citations) {
        addCitation(out, { url: c });
      }
    }
    const choices = json.choices;
    if (!Array.isArray(choices) || choices.length === 0) return;
    const choice = choices[0];
    if (!isObject(choice)) return;
    const delta = choice.delta;
    if (isObject(delta)) {
      const reasoningText = str(delta.reasoning_content) ?? str(delta.reasoning);
      if (reasoningText) {
        out.push({ type: "reasoning_delta", text: reasoningText });
      }
      const content = str(delta.content);
      if (content) {
        if (thinkFilter) {
          thinkFilter.feed(content, out);
        } else {
          out.push({ type: "delta", text: content });
        }
      }
      if (Array.isArray(delta.annotations)) {
        for (const ann of delta.annotations) {
          if (!isObject(ann)) continue;
          if (ann.type === "url_citation" && isObject(ann.url_citation)) {
            addCitation(out, {
              url: ann.url_citation.url,
              title: ann.url_citation.title,
              snippet: ann.url_citation.content,
            });
          }
        }
      }
    }
    const fr = choice.finish_reason;
    if (typeof fr === "string" && fr) {
      recordFinish(mapOpenAiFinish(fr));
    }
  }

  function processAnthropic(msg: SseMessage, out: NormalizedSseEvent[]): void {
    let json: unknown;
    try {
      json = JSON.parse(msg.data);
    } catch {
      terminalError(out, normalizedError("upstream_unavailable", true));
      return;
    }
    if (!isObject(json)) return;
    const type = str(json.type) ?? msg.event;
    switch (type) {
      case "message_start": {
        const message = json.message;
        if (isObject(message) && isObject(message.usage)) {
          const input = num(message.usage.input_tokens);
          if (input !== undefined) usagePrompt = input;
          const cached = num(message.usage.cache_read_input_tokens);
          if (cached !== undefined) usageCached = cached;
        }
        break;
      }
      case "content_block_start": {
        const block = json.content_block;
        if (isObject(block) && block.type === "web_search_tool_result") {
          const content = block.content;
          if (Array.isArray(content)) {
            for (const item of content) {
              if (isObject(item) && item.type === "web_search_result") {
                addCitation(out, { url: item.url, title: item.title });
              }
            }
          }
        }
        break;
      }
      case "content_block_delta": {
        const delta = json.delta;
        if (!isObject(delta)) break;
        const dt = str(delta.type);
        if (dt === "text_delta") {
          const text = str(delta.text);
          if (text) out.push({ type: "delta", text });
        } else if (dt === "thinking_delta") {
          const thinking = str(delta.thinking);
          if (thinking) out.push({ type: "reasoning_delta", text: thinking });
        } else if (dt === "citations_delta") {
          const citation = delta.citation;
          if (isObject(citation)) {
            addCitation(out, {
              url: citation.url,
              title: citation.title,
              snippet: citation.cited_text,
            });
          }
        }
        break;
      }
      case "message_delta": {
        const delta = json.delta;
        if (isObject(delta)) {
          const stopReason = str(delta.stop_reason);
          if (stopReason) {
            if (stopReason === "end_turn" || stopReason === "stop_sequence") {
              recordFinish("stop");
            } else if (
              stopReason === "max_tokens" ||
              stopReason === "model_context_window_exceeded"
            ) {
              recordFinish("length");
            } else if (stopReason === "refusal") {
              recordFinish("content_filter");
            } else {
              recordFinish("other");
            }
          }
        }
        const usage = json.usage;
        if (isObject(usage)) {
          const output = num(usage.output_tokens);
          if (output !== undefined) usageCompletion = output;
        }
        break;
      }
      case "message_stop": {
        terminalDone(out);
        break;
      }
      case "ping":
        break;
      case "error": {
        const err = json.error;
        let code: NormalizedSseErrorCode = "upstream_unavailable";
        if (isObject(err)) {
          const et = str(err.type);
          const em = str(err.message) ?? "";
          if (et === "overloaded_error" || et === "api_error") {
            code = "upstream_unavailable";
          } else if (et === "rate_limit_error") {
            code = "upstream_rate_limited";
          } else if (et === "authentication_error" || et === "permission_error") {
            code = "upstream_auth";
          } else if (et === "request_too_large") {
            code = "context_length_exceeded";
          } else if (et === "invalid_request_error") {
            code = /prompt is too long|context/i.test(em)
              ? "context_length_exceeded"
              : "upstream_bad_request";
          } else if (et === "not_found_error") {
            code = "upstream_bad_request";
          }
        }
        terminalError(out, normalizedError(code));
        break;
      }
      default:
        break;
    }
  }

  function mapGeminiFinish(reason: unknown): SseFinishReason {
    switch (reason) {
      case "STOP":
        return "stop";
      case "MAX_TOKENS":
        return "length";
      case "SAFETY":
      case "RECITATION":
      case "BLOCKLIST":
      case "PROHIBITED_CONTENT":
      case "SPII":
      case "IMAGE_SAFETY":
        return "content_filter";
      default:
        return "other";
    }
  }

  function processGemini(msg: SseMessage, out: NormalizedSseEvent[]): void {
    let json: unknown;
    try {
      json = JSON.parse(msg.data);
    } catch {
      terminalError(out, normalizedError("upstream_unavailable", true));
      return;
    }
    if (!isObject(json)) return;
    if (isObject(json.error)) {
      terminalError(
        out,
        normalizedError(mapNumericUpstreamErrorCode(json.error.code)),
      );
      return;
    }
    const candidates = json.candidates;
    const candidate =
      Array.isArray(candidates) && isObject(candidates[0]) ? candidates[0] : null;
    if (candidate) {
      const content = candidate.content;
      if (isObject(content) && Array.isArray(content.parts)) {
        for (const part of content.parts) {
          if (!isObject(part)) continue;
          const text = str(part.text);
          if (!text) continue;
          if (part.thought === true) {
            out.push({ type: "reasoning_delta", text });
          } else {
            out.push({ type: "delta", text });
          }
        }
      }
      const grounding = candidate.groundingMetadata;
      if (isObject(grounding) && Array.isArray(grounding.groundingChunks)) {
        for (const chunk of grounding.groundingChunks) {
          if (!isObject(chunk) || !isObject(chunk.web)) continue;
          const title = str(chunk.web.title);
          addCitation(out, {
            url: chunk.web.uri,
            title,
            domain: title ?? undefined,
          });
        }
      }
    }
    const usageMetadata = json.usageMetadata;
    if (isObject(usageMetadata)) {
      const p = num(usageMetadata.promptTokenCount);
      if (p !== undefined) usagePrompt = p;
      const c = num(usageMetadata.candidatesTokenCount);
      if (c !== undefined) usageCompletion = c;
      const t = num(usageMetadata.thoughtsTokenCount);
      if (t !== undefined) usageReasoning = t;
      const cached = num(usageMetadata.cachedContentTokenCount);
      if (cached !== undefined) usageCached = cached;
    }
    if (candidate) {
      const fr = candidate.finishReason;
      if (typeof fr === "string" && fr) {
        recordFinish(mapGeminiFinish(fr));
      }
    }
    const feedback = json.promptFeedback;
    if (isObject(feedback) && typeof feedback.blockReason === "string" && feedback.blockReason) {
      recordFinish("content_filter");
    }
  }

  function processMessage(msg: SseMessage, out: NormalizedSseEvent[]): void {
    switch (kind) {
      case "openai_compatible":
      case "openrouter":
        processOpenAiLike(msg, out);
        break;
      case "anthropic":
        processAnthropic(msg, out);
        break;
      case "gemini":
        processGemini(msg, out);
        break;
    }
  }

  function drainMessages(msgs: SseMessage[], out: NormalizedSseEvent[]): void {
    for (const msg of msgs) {
      if (finished) break;
      processMessage(msg, out);
    }
  }

  function validateAll(events: NormalizedSseEvent[]): NormalizedSseEvent[] {
    return events.filter((ev) => NormalizedSseEventSchema.safeParse(ev).success);
  }

  function push(chunk: string): NormalizedSseEvent[] {
    if (finished) return [];
    const out: NormalizedSseEvent[] = [];
    let msgs: SseMessage[];
    try {
      msgs = decoder.push(chunk);
    } catch (e) {
      if (e instanceof SseEventTooLargeError) {
        finished = true;
        return [...out, { ...STREAM_BUDGET_ERROR }];
      }
      throw e;
    }
    drainMessages(msgs, out);
    return validateAll(out);
  }

  function end(): NormalizedSseEvent[] {
    if (finished) return [];
    const out: NormalizedSseEvent[] = [];
    let msgs: SseMessage[];
    try {
      msgs = decoder.end();
    } catch (e) {
      if (e instanceof SseEventTooLargeError) {
        finished = true;
        return [{ ...STREAM_BUDGET_ERROR }];
      }
      throw e;
    }
    drainMessages(msgs, out);
    if (!finished) {
      if (thinkFilter) {
        thinkFilter.flush(out);
      }
      if (finishReason !== null) {
        terminalDone(out);
      } else {
        terminalError(out, normalizedError("upstream_unavailable", true));
      }
    }
    return validateAll(out);
  }

  function fail(
    code: NormalizedSseErrorCode,
    retryable?: boolean,
  ): NormalizedSseEvent[] {
    if (finished) return [];
    finished = true;
    return [normalizedError(code, retryable)];
  }

  return {
    push,
    end,
    fail,
    get finished() {
      return finished;
    },
  };
}
