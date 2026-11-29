export interface UserRow {
  id: string;
  email: string | null;
  display_name: string;
  avatar_url: string | null;
  role: "admin" | "member";
  is_bootstrap: number;
  access_key_hash: string | null;
  access_key_created_at: number | null;
  disabled_at: number | null;
  created_at: number;
}

export interface DeviceSessionRow {
  id: string;
  user_id: string;
  kind: "web" | "native";
  device_name: string;
  platform: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
}
