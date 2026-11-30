import type { ProviderKind } from "../domain.js";
import { DEFAULT_UPSTREAM_BASE_URLS, UpstreamRequestBuildError } from "./types.js";

export function normalizeBaseUrl(kind: ProviderKind, baseUrl: string | null): string {
  const raw = (baseUrl ?? DEFAULT_UPSTREAM_BASE_URLS[kind]).replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UpstreamRequestBuildError("invalid_base_url");
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) {
    throw new UpstreamRequestBuildError("invalid_base_url");
  }
  return raw;
}
