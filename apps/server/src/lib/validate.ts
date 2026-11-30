import type { Context } from "hono";
import type { z } from "zod";
import { ApiException, invalidRequest } from "./errors.js";

const encoder = new TextEncoder();

export async function parseJson<S extends z.ZodType>(
  c: Context,
  schema: S,
  opts: { maxBytes?: number } = {},
): Promise<z.infer<S>> {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    throw new ApiException(400, "invalid_request");
  }
  if (encoder.encode(raw).length > maxBytes) {
    throw new ApiException(413, "payload_too_large");
  }
  let json: unknown;
  if (raw.trim() === "") {
    json = {};
  } else {
    try {
      json = JSON.parse(raw);
    } catch {
      throw new ApiException(400, "invalid_request");
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw invalidRequest(parsed.error);
  return parsed.data as z.infer<S>;
}

export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.infer<S> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw invalidRequest(parsed.error);
  return parsed.data as z.infer<S>;
}
