import type { User } from "@omnispark/shared";
import type { UserRow } from "./rows.js";

export function toUserView(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    role: row.role,
    disabled: row.disabled_at != null,
    createdAt: row.created_at,
  };
}
