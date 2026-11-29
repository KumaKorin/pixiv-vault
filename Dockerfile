# Stage 1: Build frontend (React) and backend (Fastify + TypeScript)
FROM node:24-bookworm-slim AS builder

WORKDIR /app

COPY package.json ./
COPY server/package.json server/package-lock.json ./server/
COPY web/package.json web/package-lock.json ./web/

RUN npm --prefix server ci && npm --prefix web ci

COPY server ./server
COPY web ./web

RUN npm run build

# Stage 2: Production runtime with FFmpeg baked in
FROM node:24-bookworm-slim AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY server/package.json server/package-lock.json ./server/
RUN npm --prefix server ci --omit=dev

COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

ENV NODE_ENV=production \
    PORT=3721 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    FFMPEG_PATH=ffmpeg

RUN mkdir -p /app/data

EXPOSE 3721
VOLUME ["/app/data"]

CMD ["node", "server/dist/index.js"]
