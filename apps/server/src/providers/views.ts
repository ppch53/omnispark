import {
  OwnProviderViewSchema,
  SharedProviderViewSchema,
  type ModelOption,
  type OwnProviderView,
  type SharedProviderView,
} from "@omnispark/shared";
import type { ProviderRow } from "./repo.js";

export function toOwnView(row: ProviderRow): OwnProviderView {
  const view = {
    id: row.id,
    name: row.name,
    kind: row.kind,
    isShared: false as const,
    routeMode: row.route_mode,
    baseUrl: row.base_url,
    hasApiKey: row.api_key_enc != null,
    apiKeyHint: row.api_key_hint,
    models: JSON.parse(row.models_json) as ModelOption[],
    sharedWithMembers: row.shared_with_members === 1,
    sharedModelIds: JSON.parse(row.shared_model_ids_json) as string[],
    updatedAt: row.updated_at,
  };
  return OwnProviderViewSchema.parse(view);
}

/** Strict whitelist: physically omits baseUrl/hasApiKey/apiKeyHint/sharing fields. */
export function toSharedView(row: ProviderRow): SharedProviderView | null {
  const models = JSON.parse(row.models_json) as ModelOption[];
  const sharedIds = new Set(JSON.parse(row.shared_model_ids_json) as string[]);
  const filtered = models.filter((m) => sharedIds.has(m.id));
  if (filtered.length === 0) return null;
  const view = {
    id: row.id,
    name: row.name,
    kind: row.kind,
    isShared: true as const,
    routeMode: "vps_proxy" as const,
    models: filtered,
    updatedAt: row.updated_at,
  };
  return SharedProviderViewSchema.parse(view);
}
