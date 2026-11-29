import type { AppDeps } from "../deps.js";
import { htmlToText, sanitizeForContext } from "./html-text.js";

export interface FetchedPage {
  url: string;
  html: string;
  text: string;
  bytes: number;
}

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PER_PAGE_TIMEOUT_MS = 5_000;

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

/**
 * Fetch one page through the SSRF-protected outbound client with a manual
 * redirect loop (each hop re-validated). null on any failure/unsupported type.
 */
export async function fetchPage(deps: AppDeps, url: string, totalDeadlineMs: number, userId?: string): Promise<FetchedPage | null> {
  const started = Date.now();
  let current = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const remaining = totalDeadlineMs - (Date.now() - started);
      if (remaining <= 0) return null;
      const timeoutMs = Math.min(PER_PAGE_TIMEOUT_MS, remaining);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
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
          totalTimeoutMs: timeoutMs,
        });
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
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
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Enrich text with sanitization for embedding in LLM context. */
export function sanitizePageText(text: string): string {
  return sanitizeForContext(text);
}
