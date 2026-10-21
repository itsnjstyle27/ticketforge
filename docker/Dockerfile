# syntax=docker/dockerfile:1.7
# One build, four images:
#   api      Fastify API + Socket.IO        docker build --target api .
#   worker   outbox, sweeper, reconciler    docker build --target worker .
#   migrate  one-off `prisma migrate deploy` (has the dev toolchain)
#   web      Caddy serving the SPA and proxying /api and /socket.io

# ---------- dependencies (cached until a manifest changes) ----------
FROM node:22-alpine AS deps
RUN corepack enable
WORKDIR /app
# Manifests first: Docker caches layers by content, so a source edit does not reinstall everything.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY shared/package.json shared/
COPY client/package.json client/
COPY server/package.json server/prisma.config.ts server/
COPY server/prisma server/prisma
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile

# ---------- build ----------
FROM deps AS build
COPY . .
RUN pnpm build:shared \
 && pnpm --filter @ticketforge/server build \
 && pnpm --filter @ticketforge/client build
# A self-contained server folder with production dependencies only (the shared package is injected).
RUN pnpm --filter @ticketforge/server deploy --prod --legacy /out

# ---------- migrations (needs the Prisma CLI, a dev dependency) ----------
FROM build AS migrate
WORKDIR /app/server
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

# ---------- runtime base ----------
FROM node:22-alpine AS runtime
# dumb-init as PID 1: Node neither reaps zombies nor forwards signals as PID 1, so without it SIGTERM
# never reaches the graceful-shutdown handler and `docker stop` hard-kills open booking transactions.
RUN apk add --no-cache dumb-init \
 && addgroup -g 1001 -S nodejs && adduser -S -u 1001 -G nodejs app
WORKDIR /app
COPY --from=build --chown=app:nodejs /out ./
# Non-root: a compromised process lands as an unprivileged user.
USER app
ENV NODE_ENV=production
ENTRYPOINT ["dumb-init", "--"]

# ---------- API ----------
FROM runtime AS api
EXPOSE 4000
# Liveness, never readiness: a database blip must not restart every healthy API container at once.
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]

# ---------- worker ----------
FROM runtime AS worker
# The worker serves no HTTP: healthy means "wrote a heartbeat recently", not "process exists".
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node dist/worker/healthcheck.js
CMD ["node", "--enable-source-maps", "dist/worker/index.js"]

# ---------- web ----------
FROM caddy:2-alpine AS web
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/client/dist /srv/client
