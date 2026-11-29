import { describe, expect, it } from "vitest";
import {
  buildModelListRequest,
  buildUpstreamRequest,
  UpstreamRequestBuildError,
} from "../index.js";
import type { UpstreamChatRequest } from "../index.js";

function baseReq(overrides: Partial<UpstreamChatRequest> = {}): UpstreamChatRequest {
  return {
    baseUrl: null,
    apiKey: "sk-test-key",
    modelId: "gpt-test",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

describe("buildUpstreamRequest common", () => {
  it("rejects invalid base URLs", () => {
    for (const bad of [
      "ftp://x.com",
      "https://user:pass@x.com",
      "not a url",
      "javascript:alert(1)",
    ]) {
      expect(() =>
        buildUpstreamRequest("openai_compatible", baseReq({ baseUrl: bad })),
      ).toThrowError(UpstreamRequestBuildError);
      try {
        buildUpstreamRequest("openai_compatible", baseReq({ baseUrl: bad }));
        expect.unreachable();
      } catch (e) {
        expect((e as UpstreamRequestBuildError).code).toBe("invalid_base_url");
      }
    }
  });

  it("strips trailing slashes from base URL", () => {
    const r = buildUpstreamRequest(
      "openai_compatible",
      baseReq({ baseUrl: "https://api.example.com/v1/" }),
    );
    expect(r.url).toBe("https://api.example.com/v1/chat/completions");
  });

  it("throws no_messages when only system messages exist", () => {
    try {
      buildUpstreamRequest(
        "openai_compatible",
        baseReq({ messages: [{ role: "system", content: "sys" }] }),
      );
      expect.unreachable();
    } catch (e) {
      expect((e as UpstreamRequestBuildError).code).toBe("no_messages");
    }
  });

  it("concatenates system messages and merges consecutive same-role messages", () => {
    const r = buildUpstreamRequest(
      "openai_compatible",
      baseReq({
        messages: [
          { role: "system", content: "s1" },
          { role: "system", content: "s2" },
          { role: "user", content: "u1" },
          { role: "user", content: "u2" },
          { role: "assistant", content: "a1" },
        ],
      }),
    );
    const body = JSON.parse(r.body!);
    expect(body.messages[0]).toEqual({ role: "system", content: "s1\n\ns2" });
    expect(body.messages[1]).toEqual({ role: "user", content: "u1\n\nu2" });
    expect(body.messages[2]).toEqual({ role: "assistant", content: "a1" });
    expect(body.messages).toHaveLength(3);
  });
});

describe("openai_compatible request", () => {
  it("builds chat completions request with stream options", () => {
    const r = buildUpstreamRequest("openai_compatible", baseReq());
    expect(r.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(r.method).toBe("POST");
    expect(r.headers.Authorization).toBe("Bearer sk-test-key");
    expect(r.headers.Accept).toBe("text/event-stream");
    const body = JSON.parse(r.body!);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("uses max_tokens without reasoning and max_completion_tokens with reasoning", () => {
    const plain = JSON.parse(
      buildUpstreamRequest(
        "openai_compatible",
        baseReq({ maxOutputTokens: 500 }),
      ).body!,
    );
    expect(plain.max_tokens).toBe(500);
    expect(plain).not.toHaveProperty("max_completion_tokens");

    const reasoning = JSON.parse(
      buildUpstreamRequest(
        "openai_compatible",
        baseReq({ maxOutputTokens: 500, reasoning: { effort: "high" } }),
      ).body!,
    );
    expect(reasoning.max_completion_tokens).toBe(500);
    expect(reasoning).not.toHaveProperty("max_tokens");
    expect(reasoning.reasoning_effort).toBe("high");
  });

  it("adds web_search_options when enabled and temperature when set", () => {
    const body = JSON.parse(
      buildUpstreamRequest(
        "openai_compatible",
        baseReq({ enableNativeWebSearch: true, temperature: 0.5 }),
      ).body!,
    );
    expect(body.web_search_options).toEqual({});
    expect(body.temperature).toBe(0.5);
  });

  it("encodes images as image_url parts", () => {
    const body = JSON.parse(
      buildUpstreamRequest(
        "openai_compatible",
        baseReq({
          messages: [
            {
              role: "user",
              content: "look",
              images: [{ mimeType: "image/png", dataBase64: "AAAA" }],
            },
          ],
        }),
      ).body!,
    );
    const msg = body.messages[0];
    expect(msg.content[0]).toEqual({ type: "text", text: "look" });
    expect(msg.content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,AAAA" },
    });
  });
});

describe("openrouter request", () => {
  it("adds referer/title headers, plugins and reasoning object", () => {
    const r = buildUpstreamRequest(
      "openrouter",
      baseReq({
        enableNativeWebSearch: true,
        reasoning: { effort: "low" },
        maxOutputTokens: 300,
        appReferer: "https://omnispark.app",
      }),
    );
    expect(r.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(r.headers["HTTP-Referer"]).toBe("https://omnispark.app");
    expect(r.headers["X-Title"]).toBe("OmniSpark");
    const body = JSON.parse(r.body!);
    expect(body.plugins).toEqual([{ id: "web" }]);
    expect(body).not.toHaveProperty("web_search_options");
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(body).not.toHaveProperty("reasoning_effort");
    expect(body.max_tokens).toBe(300);
  });

  it("omits HTTP-Referer when not provided and uses custom title", () => {
    const r = buildUpstreamRequest(
      "openrouter",
      baseReq({ appTitle: "Custom" }),
    );
    expect(r.headers["HTTP-Referer"]).toBeUndefined();
    expect(r.headers["X-Title"]).toBe("Custom");
  });
});

describe("anthropic request", () => {
  it("uses default max_tokens 8192 and version header", () => {
    const r = buildUpstreamRequest("anthropic", baseReq());
    expect(r.url).toBe("https://api.anthropic.com/v1/messages");
    expect(r.headers["x-api-key"]).toBe("sk-test-key");
    expect(r.headers["anthropic-version"]).toBe("2023-06-01");
    const body = JSON.parse(r.body!);
    expect(body.max_tokens).toBe(8192);
    expect(body.stream).toBe(true);
  });

  it("thinking removes temperature and clamps budget to max_tokens - 1", () => {
    const body = JSON.parse(
      buildUpstreamRequest(
        "anthropic",
        baseReq({
          reasoning: { effort: "high" },
          temperature: 0.7,
          maxOutputTokens: 5000,
        }),
      ).body!,
    );
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 4999 });
    expect(body).not.toHaveProperty("temperature");

    const wideOpen = JSON.parse(
      buildUpstreamRequest(
        "anthropic",
        baseReq({ reasoning: { effort: "medium" } }),
      ).body!,
    );
    expect(wideOpen.thinking.budget_tokens).toBe(4096);
  });

  it("omits thinking when max_tokens <= 1024 and keeps temperature", () => {
    const body = JSON.parse(
      buildUpstreamRequest(
        "anthropic",
        baseReq({
          reasoning: { effort: "low" },
          maxOutputTokens: 1024,
          temperature: 0.3,
        }),
      ).body!,
    );
    expect(body).not.toHaveProperty("thinking");
    expect(body.temperature).toBe(0.3);
  });

  it("emits system string, image blocks before text, and web search tool", () => {
    const body = JSON.parse(
      buildUpstreamRequest(
        "anthropic",
        baseReq({
          enableNativeWebSearch: true,
          messages: [
            { role: "system", content: "sys" },
            {
              role: "user",
              content: "hi",
              images: [{ mimeType: "image/png", dataBase64: "AAAA" }],
            },
          ],
        }),
      ).body!,
    );
    expect(body.system).toBe("sys");
    const blocks = body.messages[0].content;
    expect(blocks[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAAA" },
    });
    expect(blocks[1]).toEqual({ type: "text", text: "hi" });
    expect(body.tools).toEqual([
      { type: "web_search_20250305", name: "web_search", max_uses: 5 },
    ]);
  });
});

describe("gemini request", () => {
  it("puts key in header only, never in URL, maps roles", () => {
    const r = buildUpstreamRequest(
      "gemini",
      baseReq({
        modelId: "gemini-2.0-flash",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
          { role: "assistant", content: "answer" },
        ],
        reasoning: { effort: "medium" },
        enableNativeWebSearch: true,
        temperature: 0.9,
        maxOutputTokens: 2048,
      }),
    );
    expect(r.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse",
    );
    expect(r.url).not.toContain("key=");
    expect(r.headers["x-goog-api-key"]).toBe("sk-test-key");
    const body = JSON.parse(r.body!);
    expect(body.contents[0]).toEqual({ role: "user", parts: [{ text: "hi" }] });
    expect(body.contents[1]).toEqual({ role: "model", parts: [{ text: "answer" }] });
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect(body.generationConfig.temperature).toBe(0.9);
    expect(body.generationConfig.maxOutputTokens).toBe(2048);
    expect(body.generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 4096,
    });
    expect(body.tools).toEqual([{ google_search: {} }]);
  });

  it("strips leading models/ prefix from model id", () => {
    const r = buildUpstreamRequest(
      "gemini",
      baseReq({ modelId: "models/gemini-2.0-flash" }),
    );
    expect(r.url).toContain("/models/gemini-2.0-flash:streamGenerateContent");
    expect(r.url).not.toContain("models/models/");
  });

  it("encodes images as inlineData and url-encodes model id", () => {
    const r = buildUpstreamRequest(
      "gemini",
      baseReq({
        modelId: "model/with slash",
        messages: [
          {
            role: "user",
            content: "hi",
            images: [{ mimeType: "image/png", dataBase64: "AAAA" }],
          },
        ],
      }),
    );
    expect(r.url).toContain("model%2Fwith%20slash");
    const body = JSON.parse(r.body!);
    expect(body.contents[0].parts).toEqual([
      { text: "hi" },
      { inlineData: { mimeType: "image/png", data: "AAAA" } },
    ]);
  });
});

describe("buildModelListRequest", () => {
  it("builds per-provider GET requests", () => {
    const oai = buildModelListRequest("openai_compatible", {
      baseUrl: null,
      apiKey: "k",
    });
    expect(oai.method).toBe("GET");
    expect(oai.url).toBe("https://api.openai.com/v1/models");
    expect(oai.headers.Authorization).toBe("Bearer k");

    const or = buildModelListRequest("openrouter", { baseUrl: null, apiKey: "k" });
    expect(or.url).toBe("https://openrouter.ai/api/v1/models");

    const ant = buildModelListRequest("anthropic", { baseUrl: null, apiKey: "k" });
    expect(ant.url).toBe("https://api.anthropic.com/v1/models");
    expect(ant.headers["x-api-key"]).toBe("k");
    expect(ant.headers["anthropic-version"]).toBe("2023-06-01");

    const gem = buildModelListRequest("gemini", { baseUrl: null, apiKey: "k" });
    expect(gem.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    expect(gem.headers["x-goog-api-key"]).toBe("k");
    expect(gem.url).not.toContain("key=");
  });
});
