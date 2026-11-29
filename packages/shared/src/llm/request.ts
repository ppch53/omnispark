import type { ProviderKind } from "../domain.js";
import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  REASONING_BUDGET_TOKENS,
  UpstreamRequestBuildError,
} from "./types.js";
import type {
  UpstreamChatMessage,
  UpstreamChatRequest,
  UpstreamHttpRequest,
} from "./types.js";
import { normalizeBaseUrl } from "./base-url.js";

interface NormalizedMessages {
  system: string | null;
  messages: UpstreamChatMessage[];
}

function normalizeMessages(input: UpstreamChatMessage[]): NormalizedMessages {
  const systemParts: string[] = [];
  const rest: UpstreamChatMessage[] = [];
  for (const m of input) {
    if (m.role === "system") {
      if (m.content) systemParts.push(m.content);
    } else {
      rest.push({ ...m, images: m.images ? [...m.images] : undefined });
    }
  }
  const merged: UpstreamChatMessage[] = [];
  for (const m of rest) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = prev.content ? `${prev.content}\n\n${m.content}` : m.content;
      if (m.images?.length) {
        prev.images = [...(prev.images ?? []), ...m.images];
      }
    } else {
      merged.push({ ...m });
    }
  }
  if (merged.length === 0) {
    throw new UpstreamRequestBuildError("no_messages");
  }
  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : null,
    messages: merged,
  };
}

function jsonHeaders(extra: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    ...extra,
  };
}

function openAiStyleMessages(
  normalized: NormalizedMessages,
): unknown[] {
  const out: unknown[] = [];
  if (normalized.system) {
    out.push({ role: "system", content: normalized.system });
  }
  for (const m of normalized.messages) {
    if (m.images?.length) {
      const parts: unknown[] = [{ type: "text", text: m.content }];
      for (const img of m.images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
        });
      }
      out.push({ role: m.role, content: parts });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

function buildOpenAiCompatible(
  base: string,
  req: UpstreamChatRequest,
  normalized: NormalizedMessages,
): UpstreamHttpRequest {
  const body: Record<string, unknown> = {
    model: req.modelId,
    messages: openAiStyleMessages(normalized),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.reasoning) {
    body.reasoning_effort = req.reasoning.effort;
    if (req.maxOutputTokens !== undefined) {
      body.max_completion_tokens = req.maxOutputTokens;
    }
  } else if (req.maxOutputTokens !== undefined) {
    body.max_tokens = req.maxOutputTokens;
  }
  if (req.enableNativeWebSearch) {
    body.web_search_options = {};
  }
  return {
    url: `${base}/chat/completions`,
    method: "POST",
    headers: jsonHeaders({ Authorization: `Bearer ${req.apiKey}` }),
    body: JSON.stringify(body),
  };
}

function buildOpenRouter(
  base: string,
  req: UpstreamChatRequest,
  normalized: NormalizedMessages,
): UpstreamHttpRequest {
  const body: Record<string, unknown> = {
    model: req.modelId,
    messages: openAiStyleMessages(normalized),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.reasoning) {
    body.reasoning = { effort: req.reasoning.effort };
  }
  if (req.maxOutputTokens !== undefined) {
    body.max_tokens = req.maxOutputTokens;
  }
  if (req.enableNativeWebSearch) {
    body.plugins = [{ id: "web" }];
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${req.apiKey}`,
    "X-Title": req.appTitle ?? "OmniSpark",
  };
  if (req.appReferer) {
    headers["HTTP-Referer"] = req.appReferer;
  }
  return {
    url: `${base}/chat/completions`,
    method: "POST",
    headers: jsonHeaders(headers),
    body: JSON.stringify(body),
  };
}

function buildAnthropic(
  base: string,
  req: UpstreamChatRequest,
  normalized: NormalizedMessages,
): UpstreamHttpRequest {
  const maxTokens = req.maxOutputTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  const messages = normalized.messages.map((m) => {
    if (m.images?.length) {
      const blocks: unknown[] = [];
      for (const img of m.images) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: img.mimeType,
            data: img.dataBase64,
          },
        });
      }
      blocks.push({ type: "text", text: m.content });
      return { role: m.role, content: blocks };
    }
    return { role: m.role, content: m.content };
  });
  const body: Record<string, unknown> = {
    model: req.modelId,
    max_tokens: maxTokens,
    stream: true,
    messages,
  };
  if (normalized.system) {
    body.system = normalized.system;
  }
  let thinking = false;
  if (req.reasoning && maxTokens > 1024) {
    const budget = Math.min(
      REASONING_BUDGET_TOKENS[req.reasoning.effort],
      maxTokens - 1,
    );
    body.thinking = { type: "enabled", budget_tokens: budget };
    thinking = true;
  }
  if (!thinking && req.temperature !== undefined) {
    body.temperature = req.temperature;
  }
  if (req.enableNativeWebSearch) {
    body.tools = [
      { type: "web_search_20250305", name: "web_search", max_uses: 5 },
    ];
  }
  return {
    url: `${base}/v1/messages`,
    method: "POST",
    headers: jsonHeaders({
      "x-api-key": req.apiKey,
      "anthropic-version": "2023-06-01",
    }),
    body: JSON.stringify(body),
  };
}

function buildGemini(
  base: string,
  req: UpstreamChatRequest,
  normalized: NormalizedMessages,
): UpstreamHttpRequest {
  const contents = normalized.messages.map((m) => {
    const parts: unknown[] = [];
    if (m.content) parts.push({ text: m.content });
    for (const img of m.images ?? []) {
      parts.push({
        inlineData: { mimeType: img.mimeType, data: img.dataBase64 },
      });
    }
    if (parts.length === 0) parts.push({ text: "" });
    return {
      role: m.role === "assistant" ? "model" : "user",
      parts,
    };
  });
  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) {
    generationConfig.temperature = req.temperature;
  }
  if (req.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = req.maxOutputTokens;
  }
  if (req.reasoning) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: REASONING_BUDGET_TOKENS[req.reasoning.effort],
    };
  }
  const body: Record<string, unknown> = { contents, generationConfig };
  if (normalized.system) {
    body.systemInstruction = { parts: [{ text: normalized.system }] };
  }
  if (req.enableNativeWebSearch) {
    body.tools = [{ google_search: {} }];
  }
  const modelId = req.modelId.startsWith("models/")
    ? req.modelId.slice("models/".length)
    : req.modelId;
  return {
    url: `${base}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`,
    method: "POST",
    headers: jsonHeaders({ "x-goog-api-key": req.apiKey }),
    body: JSON.stringify(body),
  };
}

export function buildUpstreamRequest(
  kind: ProviderKind,
  req: UpstreamChatRequest,
): UpstreamHttpRequest {
  const base = normalizeBaseUrl(kind, req.baseUrl);
  const normalized = normalizeMessages(req.messages);
  switch (kind) {
    case "openai_compatible":
      return buildOpenAiCompatible(base, req, normalized);
    case "openrouter":
      return buildOpenRouter(base, req, normalized);
    case "anthropic":
      return buildAnthropic(base, req, normalized);
    case "gemini":
      return buildGemini(base, req, normalized);
  }
}
