import { OmniSparkHttpError } from "./types.js";

/** Only explicit refresh rejection invalidates a session; transport/storage errors do not. */
export function isTerminalRefreshError(error: unknown): error is OmniSparkHttpError {
  return error instanceof OmniSparkHttpError && (
    (error.status === 401 && ["unauthorized", "refresh_token_reused"].includes(error.code)) ||
    (error.status === 403 && error.code === "account_disabled")
  );
}
