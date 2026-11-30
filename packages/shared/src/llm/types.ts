import type { ProviderKind } from "../domain.js";
import type { ReasoningEffort } from "../api.js";

export interface UpstreamImagePart {
  mimeType: string;
  dataBase64: string;
}

export interface UpstreamChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: UpstreamImagePart[];
}

export interface UpstreamChatRequest {
  baseUrl: string | null;
  apiKey: string;
  modelId: string;
  messages: UpstreamChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  reasoning?: { effort: ReasoningEffort } | null;
  enableNativeWebSearch?: boolean;
  appReferer?: string;
  appTitle?: string;
}

export interface UpstreamHttpRequest {
  url: string;
  method: "POST" | "GET";
  headers: Record<string, string>;
  body?: string;
}

export const DEFAULT_UPSTREAM_BASE_URLS: Record<ProviderKind, string> = {
  openai_compatible: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

export const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

export const REASONING_BUDGET_TOKENS: Record<ReasoningEffort, number> = {
  low: 1024,
  medium: 4096,
  high: 16384,
};

export class UpstreamRequestBuildError extends Error {
  readonly code: "no_messages" | "invalid_base_url";
  constructor(code: "no_messages" | "invalid_base_url", message?: string) {
    super(message ?? code);
    this.name = "UpstreamRequestBuildError";
    this.code = code;
  }
}
