import type { Context } from "hono";
import type { ZodError } from "zod";

export const SAFE_ERROR_MESSAGES: Record<string, string> = {
  invalid_request: "Invalid request",
  route_mode_direct: "Direct-mode providers cannot be used through the server proxy",
  ssrf_blocked: "The target address is not allowed",
  unauthorized: "Authentication required",
  refresh_token_reused: "Refresh token reuse detected; session revoked",
  forbidden: "Access denied",
  csrf_failed: "CSRF validation failed",
  account_disabled: "Account is disabled",
  registration_closed: "Registration is closed",
  invite_invalid: "Invite is invalid or exhausted",
  model_not_allowed: "Model is not allowed for this provider",
  not_found: "Not found",
  oauth_provider_disabled: "OAuth provider is not configured",
  conflict: "Conflict",
  idempotency_key_reused: "Idempotency key reused with a different request",
  sync_epoch_mismatch: "Sync epoch mismatch; full resync required",
  sync_cursor_stale: "Sync cursor is stale; full resync required",
  attachment_not_pending: "Attachment is not in pending state",
  upload_missing: "Upload is missing",
  selection_expired: "Selection conversation has expired",
  payload_too_large: "Payload too large",
  attachment_invalid: "Attachment verification failed",
  rate_limited: "Rate limit exceeded",
  too_many_concurrent_requests: "Too many concurrent requests",
  search_unavailable: "Search is unavailable",
  storage_unavailable: "Storage is not configured",
  unavailable: "Service unavailable",
  upstream_error: "Upstream provider error",
  internal: "Internal error",
};

export class ApiException extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean | undefined;
  readonly retryAfterSec: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    opts: {
      retryable?: boolean;
      retryAfterSec?: number;
      details?: Record<string, unknown>;
      message?: string;
    } = {},
  ) {
    super(opts.message ?? SAFE_ERROR_MESSAGES[code] ?? "Error");
    this.name = "ApiException";
    this.status = status;
    this.code = code;
    this.retryable = opts.retryable;
    this.retryAfterSec = opts.retryAfterSec;
    this.details = opts.details;
  }

  toBody(): { error: Record<string, unknown> } {
    const error: Record<string, unknown> = {
      code: this.code,
      message: SAFE_ERROR_MESSAGES[this.code] ?? "Error",
    };
    if (this.retryable !== undefined) error.retryable = this.retryable;
    if (this.retryAfterSec !== undefined) error.retryAfterSec = this.retryAfterSec;
    if (this.details !== undefined) error.details = this.details;
    return { error };
  }
}

export function zodIssuesDetails(err: ZodError): { issues: string[] } {
  return {
    issues: err.issues.slice(0, 20).map((i) => {
      const s = `${i.path.join(".")}: ${i.message}`;
      return s.length > 128 ? s.slice(0, 128) : s;
    }),
  };
}

export function invalidRequest(err: ZodError): ApiException {
  return new ApiException(400, "invalid_request", { details: zodIssuesDetails(err) });
}

export function makeErrorHandler(logger: { error(msg: string, fields?: Record<string, unknown>): void }) {
  return function errorHandler(err: Error, c: Context): Response {
    if (err instanceof ApiException) {
      if (err.retryAfterSec !== undefined) {
        c.header("Retry-After", String(err.retryAfterSec));
      }
      return c.json(err.toBody(), err.status as 400);
    }
    logger.error("unhandled error", { route: c.req.path, err: String(err?.message ?? err) });
    return c.json(
      { error: { code: "internal", message: SAFE_ERROR_MESSAGES.internal } },
      500,
    );
  };
}

export function notFoundHandler(c: Context): Response {
  return c.json({ error: { code: "not_found", message: SAFE_ERROR_MESSAGES.not_found } }, 404);
}
