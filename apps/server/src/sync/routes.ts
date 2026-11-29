import { Hono } from "hono";
import type { AppDeps, AppVariables } from "../deps.js";
import { makeRequireAuth } from "../auth/middleware.js";
import { ApiException } from "../lib/errors.js";
import { pullSync } from "./pull.js";
import { handleSyncPush } from "./push.js";
import { handlePromote } from "./promote.js";

export function createSyncRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

  app.get("/pull", requireAuth, (c) => {
    const result = pullSync(deps.db, c.var.auth.user.id, c.req.query(), deps.clock.now());
    return c.json(result);
  });

  app.post("/push", requireAuth, async (c) => {
    let raw: string;
    try {
      raw = await c.req.text();
    } catch {
      throw new ApiException(400, "invalid_request");
    }
    const result = handleSyncPush(deps, c.var.auth.user.id, raw);
    return c.json(result);
  });

  return app;
}

export function createPromoteRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();

  app.post("/:id/promote", requireAuth, (c) => {
    const result = handlePromote(deps, c.var.auth.user.id, c.req.param("id"));
    return c.json(result);
  });

  return app;
}
