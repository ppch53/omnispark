# syntax=docker/dockerfile:1
# OmniSpark server image. Build context MUST be the repo root:
#   docker build -f deploy/Dockerfile -t omnispark-server .

FROM node:22-bookworm-slim AS build
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@12.23.0 --activate

# workspace manifests first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/client/package.json apps/client/package.json
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/client apps/client
# deployment builds always use the real same-origin backend (plain ENV so it cannot be overridden)
ENV VITE_USE_MOCK=false
RUN pnpm --filter @omnispark/shared build && pnpm --filter @omnispark/server build && pnpm --filter @omnispark/client build
# strict-umask checkouts leave files 0600/0700 and vite copies public/ assets preserving mode;
# the runtime stage runs as non-root, so make the copied artifacts world-readable (this stage is discarded, no layer bloat)
RUN chmod 0644 package.json pnpm-workspace.yaml packages/shared/package.json apps/server/package.json \
  && chmod -R u=rwX,go=rX packages/shared/dist apps/server/dist apps/client/dist

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@12.23.0 --activate

COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=build /repo/packages/shared/package.json ./packages/shared/package.json
COPY --from=build /repo/packages/shared/dist ./packages/shared/dist
COPY --from=build /repo/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=build /repo/apps/server/package.json ./apps/server/package.json
COPY --from=build /repo/apps/server/dist ./apps/server/dist
COPY --from=build /repo/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /repo/apps/client/dist ./apps/client/dist

RUN groupadd -r omnispark && useradd -r -g omnispark omnispark \
  && mkdir -p /data && chown omnispark:omnispark /data \
  && chmod 0755 /app/apps /app/apps/server /app/apps/client /app/packages /app/packages/shared
USER omnispark
RUN test -r package.json && test -r packages/shared/package.json && test -r apps/server/package.json \
  && test -r apps/client/dist/index.html && node --check apps/server/dist/index.js \
  && cd apps/server && node --input-type=module -e "await import('@omnispark/shared')"
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "apps/server/dist/index.js"]
