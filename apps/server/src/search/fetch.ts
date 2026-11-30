import type { AppDeps, SearchLimits } from "../deps.js";
import { htmlToText, sanitizeForContext } from "./html-text.js";

export interface FetchedPage {
  url: string;
  html: string;
  text: string;
  bytes: number;
}

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isHtml(contentType: string | null): boolean {
  return contentType != null && contentType.toLowerCase().includes("text/html");
}

function resolveRedirect(location: string, base: string): string | null {
  try {
    const url = new URL(location, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

export const SEARCH_LIMIT_DEFAULTS: SearchLimits = {
  requestBudgetMs: 8_000,
  engineTimeoutMs: 5_000,
  pageTimeoutMs: 5_000,
};

export function searchLimits(deps: AppDeps): SearchLimits {
  return { ...SEARCH_LIMIT_DEFAULTS, ...deps.limits.search };
}

export interface SearchBudget {
  signal: AbortSignal;
  deadlineAt: number;
}

/**
 * Fetch one page through the SSRF-protected outbound client with a manual
 * redirect loop (each hop re-validated). One deadline covers all hops and the
 * body read; the phase signal aborts everything. null on any failure/unsupported type.
 */
export async function fetchPage(
  deps: AppDeps,
  url: string,
  budget: SearchBudget,
  userId?: string,
): Promise<FetchedPage | null> {
  const pageDeadline = Math.min(Date.now() + searchLimits(deps).pageTimeoutMs, budget.deadlineAt);
  const controller = new AbortController();
  const onPhaseAbort = () => controller.abort();
  if (budget.signal.aborted) controller.abort();
  else budget.signal.addEventListener("abort", onPhaseAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(1, pageDeadline - Date.now()));
  timer.unref?.();
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const remaining = pageDeadline - Date.now();
      if (remaining <= 0) return null;
      let res;
      try {
        res = await deps.outbound.request(current, {
          method: "GET",
          headers: {
            "User-Agent": "OmniSpark/1.0 (page fetch)",
            Accept: "text/html,application/xhtml+xml",
          },
          userId: userId ?? "search",
          signal: controller.signal,
          connectTimeoutMs: Math.min(5000, remaining),
          headersTimeoutMs: Math.min(10_000, remaining),
          totalTimeoutMs: remaining,
        });
      } catch {
        return null;
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers["location"];
        res.release();
        const next = typeof loc === "string" ? resolveRedirect(loc, current) : null;
        if (!next || hop === MAX_REDIRECTS) return null;
        current = next;
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        res.release();
        return null;
      }
      const ct = res.headers["content-type"] ?? null;
      const contentType = Array.isArray(ct) ? ct[0] : ct;
      if (!isHtml(contentType ?? null)) {
        res.release();
        return null;
      }
      try {
        const bytes = await deps.outbound.readBody(res, MAX_PAGE_BYTES);
        const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        return { url: current, html, text: htmlToText(html), bytes: bytes.length };
      } catch {
        return null;
      } finally {
        res.release();
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", onPhaseAbort);
    controller.abort();
  }
}

/** Enrich text with sanitization for embedding in LLM context. */
export function sanitizePageText(text: string): string {
  return sanitizeForContext(text);
}
