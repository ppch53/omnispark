import { Hono } from "hono";
import {
  UpsertProviderRequestSchema,
  type ModelOption,
  type ProviderKind,
} from "@omnispark/shared";
import { buildModelListRequest, parseModelList } from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { makeRequireAuth } from "../auth/middleware.js";
import { ApiException } from "../lib/errors.js";
import { parseJson } from "../lib/validate.js";
import { immediate } from "../db/database.js";
import { randomId, aesGcmEncrypt, aesGcmDecrypt } from "../lib/crypto.js";
import { getProvider, type ProviderRow } from "./repo.js";
import { toOwnView, toSharedView } from "./views.js";
import { OutboundError } from "../net/outbound.js";
import { validateStaticUrl } from "../net/ip-policy.js";
import { mapUpstreamHttpError } from "@omnispark/shared";

function keyHint(apiKey: string): string {
  return `…${apiKey.slice(-4)}`;
}

function encryptKey(deps: AppDeps, providerId: string, apiKey: string): string {
  return aesGcmEncrypt(deps.config.serverEncryptionKey, new TextEncoder().encode(apiKey), `provider:${providerId}`);
}

export function decryptKey(deps: AppDeps, row: ProviderRow): string | null {
  if (!row.api_key_enc) return null;
  const bytes = aesGcmDecrypt(deps.config.serverEncryptionKey, row.api_key_enc, `provider:${row.id}`);
  return new TextDecoder().decode(bytes);
}

function validateUpsert(deps: AppDeps, body: {
  models: ModelOption[];
  sharedWithMembers: boolean;
  sharedModelIds: string[];
  routeMode: string;
}, isAdmin: boolean): void {
  if (body.sharedWithMembers && !isAdmin) throw new ApiException(403, "forbidden");
  const modelIds = new Set(body.models.map((m) => m.id));
  for (const id of body.sharedModelIds) {
    if (!modelIds.has(id)) throw new ApiException(400, "invalid_request");
  }
  void deps;
}

export interface ProxyTarget {
  row: ProviderRow;
  apiKey: string;
}

/**
 * §5.3 — re-reads the row on every call. 404 not_found only for an unknown provider id;
 * members hitting an unshared/unusable provider get 403 model_not_allowed (contract §2.4);
 * direct-mode → 400 route_mode_direct for the owner only (members always get 403 model_not_allowed).
 */
export function resolveProxyTarget(deps: AppDeps, userId: string, providerId: string, modelId: string): ProxyTarget {
  const row = getProvider(deps.db, providerId);
  if (!row) throw new ApiException(404, "not_found");
  if (row.owner_user_id === userId) {
    if (row.route_mode === "direct") throw new ApiException(400, "route_mode_direct");
    const key = decryptKey(deps, row);
    if (!key) throw new ApiException(404, "not_found");
    const models = JSON.parse(row.models_json) as ModelOption[];
    if (!models.some((m) => m.id === modelId)) throw new ApiException(403, "model_not_allowed");
    return { row, apiKey: key };
  }
  // non-owner: contract §2.4 — once sharing is off (or the owner/key/model is unusable)
  // the proxy answers 403 model_not_allowed; only an unknown provider id is a 404
  if (row.shared_with_members !== 1 || row.route_mode === "direct") throw new ApiException(403, "model_not_allowed");
  const owner = deps.db.prepare("SELECT disabled_at FROM users WHERE id = ?").get(row.owner_user_id) as
    | { disabled_at: number | null }
    | undefined;
  if (!owner || owner.disabled_at != null) throw new ApiException(403, "model_not_allowed");
  const models = JSON.parse(row.models_json) as ModelOption[];
  const sharedIds = new Set(JSON.parse(row.shared_model_ids_json) as string[]);
  const authorized = models.filter((m) => sharedIds.has(m.id)).some((m) => m.id === modelId);
  if (!authorized) throw new ApiException(403, "model_not_allowed");
  const key = decryptKey(deps, row);
  if (!key) throw new ApiException(403, "model_not_allowed");
  return { row, apiKey: key };
}


/** §5 hardening: vps_proxy providers with a custom base URL must pass the same static SSRF rules. */
function checkBaseUrl(deps: AppDeps, baseUrl: string | null, routeMode: string): void {
  if (routeMode !== "vps_proxy" || baseUrl == null) return;
  const ok = deps.outbound.validateUrl
    ? deps.outbound.validateUrl(baseUrl)
    : (() => {
        try {
          validateStaticUrl(baseUrl, { allowHttp: false });
          return true;
        } catch {
          return false;
        }
      })();
  if (!ok) throw new ApiException(400, "ssrf_blocked");
}

export function createProviderRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireAuth);

  function broadcastChange(ownerUserId: string, affectsSharing: boolean): void {
    if (affectsSharing) deps.hub.sendToAll({ type: "providers:changed" });
    else deps.hub.sendToUser(ownerUserId, { type: "providers:changed" });
  }

  app.get("/", (c) => {
    const userId = c.var.auth.user.id;
    const rows = deps.db.prepare("SELECT * FROM providers ORDER BY created_at").all() as ProviderRow[];
    const providers: unknown[] = [];
    for (const row of rows) {
      if (row.owner_user_id === userId) {
        providers.push(toOwnView(row));
      } else if (row.shared_with_members === 1) {
        const owner = deps.db.prepare("SELECT disabled_at FROM users WHERE id = ?").get(row.owner_user_id) as
          | { disabled_at: number | null }
          | undefined;
        if (owner && owner.disabled_at == null) {
          const shared = toSharedView(row);
          if (shared) providers.push(shared);
        }
      }
    }
    return c.json({ providers });
  });

  app.post("/", async (c) => {
    const auth = c.var.auth;
    const body = await parseJson(c, UpsertProviderRequestSchema);
    validateUpsert(deps, body, auth.user.role === "admin");
    checkBaseUrl(deps, body.baseUrl, body.routeMode);
    const now = deps.clock.now();
    const id = randomId();
    const isDirect = body.routeMode === "direct";
    const row = immediate(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO providers (id, owner_user_id, name, kind, route_mode, base_url, api_key_enc, api_key_hint,
             models_json, shared_with_members, shared_model_ids_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          auth.user.id,
          body.name,
          body.kind,
          body.routeMode,
          body.baseUrl,
          !isDirect && body.apiKey ? encryptKey(deps, id, body.apiKey) : null,
          !isDirect && body.apiKey ? keyHint(body.apiKey) : null,
          JSON.stringify(body.models),
          !isDirect && body.sharedWithMembers ? 1 : 0,
          JSON.stringify(isDirect ? [] : body.sharedModelIds),
          now,
          now,
        );
      return getProvider(deps.db, id)!;
    });
    broadcastChange(auth.user.id, row.shared_with_members === 1);
    return c.json(toOwnView(row), 201);
  });

  function loadForWrite(c: { var: { auth: { user: { id: string } } } }, id: string): ProviderRow {
    const row = getProvider(deps.db, id);
    if (!row) throw new ApiException(404, "not_found");
    if (row.owner_user_id !== c.var.auth.user.id) {
      if (row.shared_with_members === 1) throw new ApiException(403, "forbidden");
      throw new ApiException(404, "not_found");
    }
    return row;
  }

  app.put("/:id", async (c) => {
    const auth = c.var.auth;
    const body = await parseJson(c, UpsertProviderRequestSchema);
    const id = c.req.param("id");
    if (body.id !== undefined && body.id !== id) throw new ApiException(400, "invalid_request");
    const existing = loadForWrite(c, id);
    validateUpsert(deps, body, auth.user.role === "admin");
    checkBaseUrl(deps, body.baseUrl, body.routeMode);
    const now = deps.clock.now();
    const isDirect = body.routeMode === "direct";
    // key update semantics: undefined/null → keep; string → replace (vps_proxy only)
    let keyEnc: string | null = existing.api_key_enc;
    let hint: string | null = existing.api_key_hint;
    if (isDirect) {
      keyEnc = null;
      hint = null;
    } else if (typeof body.apiKey === "string" && body.apiKey.length > 0) {
      keyEnc = encryptKey(deps, id, body.apiKey);
      hint = keyHint(body.apiKey);
    }
    const sharingBefore = existing.shared_with_members === 1;
    const sharedIdsBefore = existing.shared_model_ids_json;
    const sharingAfter = !isDirect && body.sharedWithMembers;
    const sharedIdsAfter = JSON.stringify(isDirect ? [] : body.sharedModelIds);
    deps.db
      .prepare(
        `UPDATE providers SET name = ?, kind = ?, route_mode = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?,
           models_json = ?, shared_with_members = ?, shared_model_ids_json = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        body.name,
        body.kind,
        body.routeMode,
        body.baseUrl,
        keyEnc,
        hint,
        JSON.stringify(body.models),
        sharingAfter ? 1 : 0,
        sharedIdsAfter,
        now,
        id,
      );
    const affectsSharing =
      sharingBefore !== sharingAfter || (sharingAfter && sharedIdsBefore !== sharedIdsAfter);
    broadcastChange(auth.user.id, affectsSharing);
    return c.json(toOwnView(getProvider(deps.db, id)!));
  });

  app.delete("/:id", (c) => {
    const auth = c.var.auth;
    const row = loadForWrite(c, c.req.param("id"));
    deps.db.prepare("DELETE FROM providers WHERE id = ?").run(row.id);
    broadcastChange(auth.user.id, row.shared_with_members === 1);
    return c.body(null, 204);
  });

  app.post("/:id/test", async (c) => {
    const startedAt = deps.clock.now();
    const row = getProvider(deps.db, c.req.param("id"));
    if (!row) throw new ApiException(404, "not_found");
    if (row.owner_user_id !== c.var.auth.user.id) {
      if (row.shared_with_members === 1) throw new ApiException(403, "forbidden");
      throw new ApiException(404, "not_found");
    }
    if (row.route_mode === "direct") throw new ApiException(400, "route_mode_direct");
    const key = decryptKey(deps, row);
    if (!key) throw new ApiException(400, "invalid_request");

    const finish = (ok: boolean, errorCode: string | null, message: string | null) =>
      c.json({ ok, latencyMs: Math.max(0, deps.clock.now() - startedAt), errorCode, message });

    try {
      const req = buildModelListRequest(row.kind as ProviderKind, { baseUrl: row.base_url, apiKey: key });
      const res = await deps.outbound.request(req.url, {
        method: req.method,
        headers: req.headers,
        userId: c.var.auth.user.id,
        connectTimeoutMs: 5000,
        totalTimeoutMs: 10_000,
      });
      const bodyBytes = await deps.outbound.readBody(res, 1024 * 1024);
      if (res.status < 200 || res.status >= 300) {
        const mapped = mapUpstreamHttpError(row.kind as ProviderKind, res.status);
        const allowed = ["upstream_auth", "upstream_rate_limited", "upstream_unavailable", "upstream_bad_request"];
        const code = allowed.includes(mapped.code) ? mapped.code : "internal";
        return finish(false, code, code === "internal" ? "Internal error" : mapped.message);
      }
      parseModelList(row.kind as ProviderKind, JSON.parse(new TextDecoder().decode(bodyBytes)));
      return finish(true, null, null);
    } catch (e) {
      if (e instanceof OutboundError) {
        if (e.code === "ssrf_blocked") return finish(false, "ssrf_blocked", "The target address is not allowed");
        if (e.code === "timeout") return finish(false, "timeout", "Upstream request timed out");
        return finish(false, "internal", "Internal error");
      }
      return finish(false, "internal", "Internal error");
    }
  });

  app.get("/:id/models", async (c) => {
    const row = getProvider(deps.db, c.req.param("id"));
    if (!row) throw new ApiException(404, "not_found");
    if (row.owner_user_id !== c.var.auth.user.id) {
      if (row.shared_with_members === 1) throw new ApiException(403, "forbidden");
      throw new ApiException(404, "not_found");
    }
    if (row.route_mode === "direct") throw new ApiException(400, "route_mode_direct");
    const key = decryptKey(deps, row);
    if (!key) throw new ApiException(400, "invalid_request");
    try {
      const req = buildModelListRequest(row.kind as ProviderKind, { baseUrl: row.base_url, apiKey: key });
      const res = await deps.outbound.request(req.url, {
        method: req.method,
        headers: req.headers,
        userId: c.var.auth.user.id,
        connectTimeoutMs: 5000,
        totalTimeoutMs: 10_000,
      });
      const bodyBytes = await deps.outbound.readBody(res, 1024 * 1024);
      if (res.status < 200 || res.status >= 300) throw new Error("upstream");
      const models = parseModelList(row.kind as ProviderKind, JSON.parse(new TextDecoder().decode(bodyBytes)));
      return c.json({ models });
    } catch {
      throw new ApiException(502, "upstream_error");
    }
  });

  return app;
}
