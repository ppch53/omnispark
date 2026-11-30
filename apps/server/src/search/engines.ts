import type { AppDeps } from "../deps.js";
import { SafeHttpUrlSchema } from "@omnispark/shared";
import { searchLimits, type SearchBudget } from "./fetch.js";

export interface RawResult {
  url: string;
  title: string;
  snippet: string;
}

export interface EngineOutcome {
  ok: boolean;
  results: RawResult[];
  unresponsiveEngines: string[];
}

const UA = { "User-Agent": "OmniSpark/1.0", Accept: "application/json" };

async function fetchJson(
  deps: AppDeps,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
  budget: SearchBudget,
): Promise<unknown> {
  const timeoutMs = Math.min(searchLimits(deps).engineTimeoutMs, budget.deadlineAt - Date.now());
  if (timeoutMs <= 0 || budget.signal.aborted) throw new Error("search budget exhausted");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onBudgetAbort = () => controller.abort();
  budget.signal.addEventListener("abort", onBudgetAbort, { once: true });
  try {
    const res = await deps.fixedFetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    } as RequestInit);
    if (!res.ok) throw new Error(`engine http ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    budget.signal.removeEventListener("abort", onBudgetAbort);
    controller.abort();
  }
}

export async function searchSearxng(
  deps: AppDeps,
  query: string,
  opts: { maxResults: number; language: string; timeRange: string | null },
  budget: SearchBudget,
): Promise<EngineOutcome> {
  const base = deps.config.searxngInternalUrl;
  if (!base) return { ok: false, results: [], unresponsiveEngines: [] };
  try {
    const params = new URLSearchParams({ q: query, format: "json", safesearch: "1" });
    if (opts.language !== "auto") params.set("language", opts.language);
    if (opts.timeRange) params.set("time_range", opts.timeRange);
    const json = (await fetchJson(deps, `${base}/search?${params.toString()}`, { method: "GET", headers: UA }, budget)) as {
      results?: { url?: string; title?: string; content?: string }[];
      unresponsive_engines?: [string, string][];
    };
    const results = (json.results ?? [])
      .filter((r) => typeof r.url === "string")
      .map((r) => ({ url: r.url!, title: r.title ?? "", snippet: r.content ?? "" }));
    return {
      ok: true,
      results,
      unresponsiveEngines: (json.unresponsive_engines ?? []).map(([name]) => name),
    };
  } catch {
    return { ok: false, results: [], unresponsiveEngines: [] };
  }
}

export async function searchTavily(
  deps: AppDeps,
  query: string,
  opts: { maxResults: number; timeRange: string | null },
  budget: SearchBudget,
): Promise<EngineOutcome> {
  const key = deps.config.tavilyApiKey;
  if (!key) return { ok: false, results: [], unresponsiveEngines: [] };
  try {
    const json = (await fetchJson(deps, "https://api.tavily.com/search", {
      method: "POST",
      headers: { ...UA, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        max_results: opts.maxResults,
        search_depth: "basic",
        ...(opts.timeRange ? { time_range: opts.timeRange } : {}),
      }),
    }, budget)) as { results?: { url?: string; title?: string; content?: string }[] };
    return {
      ok: true,
      results: (json.results ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({ url: r.url!, title: r.title ?? "", snippet: r.content ?? "" })),
      unresponsiveEngines: [],
    };
  } catch {
    return { ok: false, results: [], unresponsiveEngines: [] };
  }
}

export async function searchBocha(
  deps: AppDeps,
  query: string,
  opts: { maxResults: number; timeRange: string | null },
  budget: SearchBudget,
): Promise<EngineOutcome> {
  const key = deps.config.bochaApiKey;
  if (!key) return { ok: false, results: [], unresponsiveEngines: [] };
  const freshness = opts.timeRange
    ? ({ day: "oneDay", week: "oneWeek", month: "oneMonth", year: "oneYear" } as const)[opts.timeRange as "day"]
    : undefined;
  try {
    const json = (await fetchJson(deps, "https://api.bochaai.com/v1/web-search", {
      method: "POST",
      headers: { ...UA, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        count: opts.maxResults,
        summary: true,
        ...(freshness ? { freshness } : {}),
      }),
    }, budget)) as { data?: { webPages?: { value?: { url?: string; name?: string; snippet?: string; summary?: string }[] } } };
    return {
      ok: true,
      results: (json.data?.webPages?.value ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({ url: r.url!, title: r.name ?? "", snippet: r.summary ?? r.snippet ?? "" })),
      unresponsiveEngines: [],
    };
  } catch {
    return { ok: false, results: [], unresponsiveEngines: [] };
  }
}

export function isSafeHttpUrl(url: string): boolean {
  return SafeHttpUrlSchema.safeParse(url).success;
}
