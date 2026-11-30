import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { createOutboundClient } from "../net/outbound.js";
import type { OutboundClient } from "../deps.js";

export interface FakeUpstream {
  port: number;
  close(): Promise<void>;
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[];
}

export type UpstreamHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
) => void | Promise<void>;

export async function createFakeUpstream(handler: UpstreamHandler): Promise<FakeUpstream> {
  const requests: FakeUpstream["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body });
      void Promise.resolve(handler(req, res, body)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * Outbound client for tests: DNS lookup maps any *.test hostname to a public IP;
 * dial ignores the target and connects a plain socket to the local fake server.
 * allowHttp enabled so test URLs can be http://api.upstream.test/...
 */
export function createTestOutbound(
  upstream: FakeUpstream,
  opts: { lookupMap?: Record<string, string>; maxConcurrentPerUser?: number; maxConcurrentGlobal?: number } = {},
): OutboundClient {
  return createOutboundClient({
    allowHttp: true,
    maxConcurrentPerUser: opts.maxConcurrentPerUser,
    maxConcurrentGlobal: opts.maxConcurrentGlobal,
    lookup: async (hostname: string) => {
      const mapped = opts.lookupMap?.[hostname];
      if (mapped) return [{ address: mapped, family: 4 as const }];
      if (hostname.endsWith(".test")) return [{ address: "93.184.216.34", family: 4 as const }];
      return [{ address: "93.184.216.34", family: 4 as const }];
    },
    dial: () => net.connect({ host: "127.0.0.1", port: upstream.port }),
  }) as OutboundClient;
}

export interface ParsedSseEvent {
  data: string;
  json: unknown;
}

/** Parse a full SSE body text into events (data-only, ignoring comments). */
export function parseSseBody(text: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    let json: unknown = null;
    try {
      json = JSON.parse(data);
    } catch {
      json = null;
    }
    events.push({ data, json });
  };
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  flush();
  return events;
}

export function insertProvider(
  db: import("../db/database.js").Db,
  row: {
    id: string;
    ownerUserId: string;
    kind?: string;
    routeMode?: string;
    baseUrl?: string | null;
    apiKeyEnc?: string | null;
    apiKeyHint?: string | null;
    models?: { id: string; label: string }[];
    sharedWithMembers?: number;
    sharedModelIds?: string[];
  },
): void {
  const now = Date.now();
  db.prepare(
    `INSERT INTO providers (id, owner_user_id, name, kind, route_mode, base_url, api_key_enc, api_key_hint,
       models_json, shared_with_members, shared_model_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.ownerUserId,
    "p",
    row.kind ?? "openai_compatible",
    row.routeMode ?? "vps_proxy",
    row.baseUrl ?? null,
    row.apiKeyEnc ?? null,
    row.apiKeyHint ?? null,
    JSON.stringify(row.models ?? [{ id: "gpt-4o", label: "GPT-4o" }]),
    row.sharedWithMembers ?? 0,
    JSON.stringify(row.sharedModelIds ?? []),
    now,
    now,
  );
}
