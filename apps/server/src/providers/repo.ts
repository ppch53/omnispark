import type { Db } from "../db/database.js";

export interface ProviderRow {
  id: string;
  owner_user_id: string;
  name: string;
  kind: string;
  route_mode: string;
  base_url: string | null;
  api_key_enc: string | null;
  api_key_hint: string | null;
  models_json: string;
  shared_with_members: number;
  shared_model_ids_json: string;
  created_at: number;
  updated_at: number;
}

export function getProvider(db: Db, id: string): ProviderRow | undefined {
  return db.prepare("SELECT * FROM providers WHERE id = ?").get(id) as ProviderRow | undefined;
}
