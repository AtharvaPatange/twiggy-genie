# syntax=docker/dockerfile:1

# ---- build: compile the server and the web app -------------------------------
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json web/
RUN npm --prefix web ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src src
COPY web web
RUN npm run build:server && npm --prefix web run build

# ---- run: production dependencies only, non-root ----------------------------
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY data data
# Only used when DATABASE_URL is not set (embedded Postgres keeps its files here).
RUN mkdir -p .data && chown -R node:node .data
USER node
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD wget -qO- "http://127.0.0.1:${PORT:-4100}/healthz" || exit 1
CMD ["node", "dist/index.js"]
