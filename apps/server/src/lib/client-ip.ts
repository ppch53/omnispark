import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";

export function clientIp(c: Context, trustProxy: boolean): string | null {
  if (trustProxy) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return last;
    }
  }
  try {
    const info = getConnInfo(c);
    return info.remote.address ?? null;
  } catch {
    return null;
  }
}

export function ipHint(ip: string | null): string | null {
  if (!ip) return null;
  if (ip.includes(".")) {
    const parts = ip.split(".");
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
    return null;
  }
  if (ip.includes(":")) {
    const groups = ip.split(":").filter((g) => g !== "");
    if (groups.length >= 3) return `${groups[0]}:${groups[1]}:${groups[2]}::x`;
    return null;
  }
  return null;
}
