import { Hono } from "hono";
import type { Server as HttpServer } from "node:http";
import type { AppDeps, AppVariables } from "./deps.js";
import { makeErrorHandler, notFoundHandler } from "./lib/errors.js";
import { securityHeaders, corsMiddleware } from "./lib/http-security.js";
import { apiBodyLimit } from "./lib/body-limit.js";
import { createAuthRoutes } from "./auth/routes.js";
import { createDeviceRoutes } from "./auth/device.js";
import { createOAuthRoutes, createAppExchangeRoutes } from "./auth/oauth.js";
import { createAdminRoutes } from "./admin/routes.js";
import { createSyncRoutes, createPromoteRoutes } from "./sync/routes.js";
import { createProviderRoutes } from "./providers/routes.js";
import { createProxyRoutes } from "./proxy/routes.js";
import { createSearchRoutes } from "./search/routes.js";
import { createAttachmentRoutes } from "./attachments/routes.js";
import { mountStatic } from "./web/static.js";
import { createJobs, type Jobs } from "./jobs.js";
import { attachWebSocket } from "./ws/server.js";

export interface ServerApp {
  app: Hono<{ Variables: AppVariables }>;
  jobs: Jobs;
  attachWebSocket(server: HttpServer): () => void;
  shutdown(): Promise<void>;
}

export function createServerApp(deps: AppDeps): ServerApp {
  const app = new Hono<{ Variables: AppVariables }>();

  app.onError(makeErrorHandler(deps.logger));
  app.notFound(notFoundHandler);
  app.use("*", securityHeaders());
  app.use("*", corsMiddleware(deps.config));
  app.use("/api/*", apiBodyLimit());

  app.get("/api/health", (c) => c.json({ ok: true }));

  if (deps.config.androidAppLinkSha256.length > 0) {
    app.get("/.well-known/assetlinks.json", (c) =>
      c.json([
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: deps.config.appBundleId,
            sha256_cert_fingerprints: deps.config.androidAppLinkSha256,
          },
        },
      ]),
    );
  }

  app.route("/api/auth", createAuthRoutes(deps));
  app.route("/api/auth", createDeviceRoutes(deps));
  app.route("/api/auth/oauth", createOAuthRoutes(deps));
  app.route("/api/auth/app", createAppExchangeRoutes(deps));
  app.route("/api/admin", createAdminRoutes(deps));
  app.route("/api/sync", createSyncRoutes(deps));
  app.route("/api/selections", createPromoteRoutes(deps));
  app.route("/api/providers", createProviderRoutes(deps));
  app.route("/api/proxy", createProxyRoutes(deps));
  app.route("/api/search", createSearchRoutes(deps));
  app.route("/api/attachments", createAttachmentRoutes(deps));

  // static SPA (never shadows /api/* or /ws)
  const defaultDist = new URL("../../client/dist", import.meta.url).pathname;
  mountStatic(app, deps, deps.config.webDistDir ?? defaultDist);

  const jobs = createJobs(deps);

  return {
    app,
    jobs,
    attachWebSocket: (server: HttpServer) => attachWebSocket(server, deps),
    async shutdown() {
      deps.streams.abortAll();
      deps.hub.closeAll(1001);
    },
  };
}
