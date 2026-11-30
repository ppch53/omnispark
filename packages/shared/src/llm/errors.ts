import type { NormalizedSseErrorCode, NormalizedSseEvent } from "../api.js";
import type { ProviderKind } from "../domain.js";

export const SAFE_SSE_ERROR_MESSAGES: Record<NormalizedSseErrorCode, string> = {
  upstream_auth: "Upstream authentication failed",
  upstream_rate_limited: "Upstream rate limit exceeded",
  upstream_unavailable: "Upstream service is unavailable",
  upstream_bad_request: "Upstream rejected the request",
  context_length_exceeded: "Context length exceeded",
  content_filtered: "Content was filtered by the upstream provider",
  model_not_allowed: "Model is not allowed for this provider",
  quota_exceeded: "Upstream quota exceeded",
  stream_budget_exceeded: "Upstream stream size limit exceeded",
  timeout: "Upstream request timed out",
  aborted: "Request was aborted",
  internal: "Internal error",
};

export type NormalizedSseErrorEvent = Extract<
  NormalizedSseEvent,
  { type: "error" }
>;

const DEFAULT_RETRYABLE: Partial<Record<NormalizedSseErrorCode, boolean>> = {
  upstream_rate_limited: true,
  upstream_unavailable: true,
  timeout: true,
};

export function normalizedError(
  code: NormalizedSseErrorCode,
  retryable?: boolean,
): NormalizedSseErrorEvent {
  return {
    type: "error",
    code,
    message: SAFE_SSE_ERROR_MESSAGES[code],
    retryable: retryable ?? DEFAULT_RETRYABLE[code] ?? false,
  };
}

const CONTEXT_LENGTH_RE =
  /context[_ ]length|maximum context|prompt is too long|too many tokens|exceeds the maximum/i;

export function mapUpstreamHttpError(
  _kind: ProviderKind,
  status: number,
  bodyText?: string,
): NormalizedSseErrorEvent {
  let code: NormalizedSseErrorCode;
  if (status === 401 || status === 403) {
    code = "upstream_auth";
  } else if (status === 402) {
    code = "quota_exceeded";
  } else if (status === 408 || status === 504) {
    code = "timeout";
  } else if (status === 429) {
    code = "upstream_rate_limited";
  } else if (
    status === 400 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 422
  ) {
    if (
      status === 413 ||
      (bodyText !== undefined && CONTEXT_LENGTH_RE.test(bodyText))
    ) {
      code = "context_length_exceeded";
    } else {
      code = "upstream_bad_request";
    }
  } else if (status >= 500 && status < 600) {
    code = "upstream_unavailable";
  } else {
    code = "internal";
  }
  return normalizedError(code);
}
