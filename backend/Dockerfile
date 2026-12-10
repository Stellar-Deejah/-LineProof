# Build context must be the monorepo root: docker build -f backend/Dockerfile .
FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo

# Copy workspace manifests first for better layer caching
FROM base AS deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY sdk/package.json ./sdk/
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
# Install only backend + sdk dependencies
RUN pnpm install --frozen-lockfile --filter @lineproof/backend...

# Install production-only dependencies for the minimal runtime image
FROM base AS prod-deps
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY sdk/package.json ./sdk/
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN pnpm install --prod --frozen-lockfile --ignore-scripts --filter @lineproof/backend...

# Build SDK first (backend depends on it)
FROM deps AS build-sdk
COPY sdk/ ./sdk/
RUN pnpm --filter @lineproof/sdk build

# Build backend
FROM build-sdk AS build-backend
COPY backend/ ./backend/
RUN pnpm --filter @lineproof/backend build

# Minimal runtime image
FROM node:22-alpine AS runtime

RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && addgroup -S lineproof && adduser -S lineproof -G lineproof
WORKDIR /app

COPY --from=build-backend --chown=lineproof:lineproof /repo/backend/dist ./backend/dist
COPY --from=build-backend --chown=lineproof:lineproof /repo/backend/package.json ./backend/package.json
COPY --from=prod-deps --chown=lineproof:lineproof /repo/node_modules ./node_modules
COPY --from=prod-deps --chown=lineproof:lineproof /repo/backend/node_modules ./backend/node_modules
COPY --from=prod-deps --chown=lineproof:lineproof /repo/sdk/node_modules ./sdk/node_modules
COPY --from=build-sdk --chown=lineproof:lineproof /repo/sdk/dist ./sdk/dist
COPY --from=build-sdk --chown=lineproof:lineproof /repo/sdk/package.json ./sdk/package.json

WORKDIR /app/backend
ENV NODE_ENV=production
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:4000/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

USER lineproof
CMD ["node", "dist/index.js"]
