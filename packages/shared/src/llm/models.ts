import type { ModelOption, ProviderKind } from "../domain.js";
import type { UpstreamHttpRequest } from "./types.js";
import { normalizeBaseUrl } from "./base-url.js";

export function buildModelListRequest(
  kind: ProviderKind,
  opts: { baseUrl: string | null; apiKey: string },
): UpstreamHttpRequest {
  const base = normalizeBaseUrl(kind, opts.baseUrl);
  switch (kind) {
    case "openai_compatible":
    case "openrouter":
      return {
        url: `${base}/models`,
        method: "GET",
        headers: { Authorization: `Bearer ${opts.apiKey}` },
      };
    case "anthropic":
      return {
        url: `${base}/v1/models`,
        method: "GET",
        headers: {
          "x-api-key": opts.apiKey,
          "anthropic-version": "2023-06-01",
        },
      };
    case "gemini":
      return {
        url: `${base}/models`,
        method: "GET",
        headers: { "x-goog-api-key": opts.apiKey },
      };
  }
}

const MAX_MODELS = 500;

function toModelOption(id: string, label: string): ModelOption | null {
  if (!id || !label) return null;
  return {
    id,
    label,
    supportsVision: false,
    supportsNativeWebSearch: false,
    supportsReasoning: false,
  };
}

export function parseModelList(kind: ProviderKind, json: unknown): ModelOption[] {
  const out: ModelOption[] = [];
  if (typeof json !== "object" || json === null) return out;
  const root = json as Record<string, unknown>;

  if (kind === "gemini") {
    const models = root.models;
    if (!Array.isArray(models)) return out;
    for (const entry of models) {
      if (out.length >= MAX_MODELS) break;
      if (typeof entry !== "object" || entry === null) continue;
      const e = entry as Record<string, unknown>;
      const name = typeof e.name === "string" ? e.name : "";
      const id = name.startsWith("models/") ? name.slice("models/".length) : name;
      const displayName =
        typeof e.displayName === "string" && e.displayName ? e.displayName : id;
      const opt = toModelOption(id, displayName);
      if (opt) out.push(opt);
    }
    return out;
  }

  const data = root.data;
  if (!Array.isArray(data)) return out;
  for (const entry of data) {
    if (out.length >= MAX_MODELS) break;
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === "string" ? e.id : "";
    const displayName =
      typeof e.display_name === "string" && e.display_name
        ? e.display_name
        : typeof e.displayName === "string" && e.displayName
          ? e.displayName
          : typeof e.name === "string" && e.name
            ? e.name
            : id;
    const opt = toModelOption(id, displayName);
    if (opt) out.push(opt);
  }
  return out;
}
