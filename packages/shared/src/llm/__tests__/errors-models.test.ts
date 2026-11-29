import { describe, expect, it } from "vitest";
import { NormalizedSseEventSchema } from "../../api.js";
import {
  mapUpstreamHttpError,
  normalizedError,
  parseModelList,
  SAFE_SSE_ERROR_MESSAGES,
} from "../index.js";
import type { ProviderKind } from "../../domain.js";

const KINDS: ProviderKind[] = ["openai_compatible", "openrouter", "anthropic", "gemini"];

describe("mapUpstreamHttpError", () => {
  it("maps status codes per contract", () => {
    const cases: Array<[number, string]> = [
      [401, "upstream_auth"],
      [403, "upstream_auth"],
      [402, "quota_exceeded"],
      [408, "timeout"],
      [504, "timeout"],
      [429, "upstream_rate_limited"],
      [400, "upstream_bad_request"],
      [404, "upstream_bad_request"],
      [409, "upstream_bad_request"],
      [422, "upstream_bad_request"],
      [413, "context_length_exceeded"],
      [500, "upstream_unavailable"],
      [502, "upstream_unavailable"],
      [503, "upstream_unavailable"],
      [529, "upstream_unavailable"],
      [418, "internal"],
    ];
    for (const kind of KINDS) {
      for (const [status, expected] of cases) {
        const ev = mapUpstreamHttpError(kind, status);
        expect(ev.code, `${kind} ${status}`).toBe(expected);
        expect(ev.message).toBe(SAFE_SSE_ERROR_MESSAGES[ev.code]);
        expect(NormalizedSseEventSchema.safeParse(ev).success).toBe(true);
      }
    }
  });

  it("context-length body patterns upgrade 400 to context_length_exceeded", () => {
    for (const body of [
      "maximum context length exceeded",
      "prompt is too long",
      "too many tokens in request",
      "context_length overflow",
      "input exceeds the maximum allowed",
    ]) {
      expect(mapUpstreamHttpError("openai_compatible", 400, body).code).toBe(
        "context_length_exceeded",
      );
    }
    expect(mapUpstreamHttpError("openai_compatible", 400, "some other error").code).toBe(
      "upstream_bad_request",
    );
  });

  it("never leaks upstream body text or api keys", () => {
    const ev = mapUpstreamHttpError(
      "openai_compatible",
      400,
      "invalid key sk-test-LEAK123456789 provided, maximum context length",
    );
    expect(JSON.stringify(ev)).not.toContain("sk-test-LEAK123456789");
    expect(ev.message).toBe(SAFE_SSE_ERROR_MESSAGES.context_length_exceeded);
  });

  it("stream_budget_exceeded safe message is exact", () => {
    expect(SAFE_SSE_ERROR_MESSAGES.stream_budget_exceeded).toBe(
      "Upstream stream size limit exceeded",
    );
  });

  it("normalizedError defaults retryable per code", () => {
    expect(normalizedError("upstream_rate_limited").retryable).toBe(true);
    expect(normalizedError("upstream_unavailable").retryable).toBe(true);
    expect(normalizedError("timeout").retryable).toBe(true);
    expect(normalizedError("upstream_auth").retryable).toBe(false);
    expect(normalizedError("internal").retryable).toBe(false);
    expect(normalizedError("upstream_auth", true).retryable).toBe(true);
  });
});

describe("parseModelList", () => {
  it("parses openai-style data array with id/name fallbacks", () => {
    const models = parseModelList("openai_compatible", {
      data: [
        { id: "gpt-4o" },
        { id: "gpt-4", name: "GPT Four" },
        { id: "gpt-x", display_name: "Display X" },
        { noId: true },
        "junk",
        { id: "" },
      ],
    });
    expect(models).toHaveLength(3);
    expect(models[0]).toMatchObject({ id: "gpt-4o", label: "gpt-4o" });
    expect(models[1]).toMatchObject({ id: "gpt-4", label: "GPT Four" });
    expect(models[2]).toMatchObject({ id: "gpt-x", label: "Display X" });
  });

  it("parses anthropic display_name", () => {
    const models = parseModelList("anthropic", {
      data: [{ id: "claude-3", display_name: "Claude 3" }],
    });
    expect(models[0]).toMatchObject({ id: "claude-3", label: "Claude 3" });
  });

  it("parses gemini models and strips models/ prefix", () => {
    const models = parseModelList("gemini", {
      models: [
        { name: "models/gemini-2.0-flash", displayName: "Gemini 2 Flash" },
        { name: "models/gemini-pro" },
        { junk: true },
      ],
    });
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ id: "gemini-2.0-flash", label: "Gemini 2 Flash" });
    expect(models[1]).toMatchObject({ id: "gemini-pro", label: "gemini-pro" });
  });

  it("caps at 500 models", () => {
    const data = Array.from({ length: 600 }, (_, i) => ({ id: `m${i}` }));
    expect(parseModelList("openai_compatible", { data })).toHaveLength(500);
  });

  it("returns empty for malformed payloads", () => {
    expect(parseModelList("openai_compatible", null)).toEqual([]);
    expect(parseModelList("openai_compatible", {})).toEqual([]);
    expect(parseModelList("gemini", { data: [] })).toEqual([]);
  });
});
