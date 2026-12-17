# syntax=docker/dockerfile:1.7
# Dockerfile for the @proctira/public-website Next.js application.
# Build context: monorepo root.
#
# Runtime configuration (PRC-L223), injected by the orchestrator; no values
# are baked into the image:
#   CONTACT_WEBHOOK_URL   https CRM/ticketing sink for /api/contact. Treat it as
#                         a secret (it may carry a token). Without a valid value
#                         in production /api/ready answers 503 (degraded).
#   STATUS_PROBE_*        status page probe URLs (see src/lib/status-probes.ts)
#   TRUSTED_PROXY_HOPS    proxies that append X-Forwarded-For (default 1)
#   CONTACT_LOG_HASH_SALT optional salt for hashed contact log fields
# Probes: liveness/startup GET /api/health, readiness GET /api/ready.
# PRC-L223: base images are pinned to the multi-arch index digest of
# node:20-alpine. Dependabot (docker ecosystem, .github/dependabot.yml) bumps the
# tag and digest together; tools/scripts/__tests__/dockerfile-digest-pin.test.mjs
# rejects a tag-only or build-arg FROM.

FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS base
RUN apk add --no-cache libc6-compat curl
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY turbo.json tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
COPY plugins ./plugins
COPY themes ./themes
COPY tools ./tools
RUN pnpm install --frozen-lockfile

FROM deps AS builder
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
RUN pnpm --filter "@proctira/public-website..." run build

FROM node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS runner
RUN apk add --no-cache curl
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3003
ENV HOSTNAME=0.0.0.0

RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs nextjs

COPY --from=builder --chown=nextjs:nodejs /app/apps/public-website/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/apps/public-website/.next/static ./apps/public-website/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/apps/public-website/public ./apps/public-website/public

USER nextjs
EXPOSE 3003

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl --fail "http://127.0.0.1:${PORT}/api/health" || exit 1

WORKDIR /app/apps/public-website
CMD ["node", "server.js"]
