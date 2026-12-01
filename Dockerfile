# syntax=docker/dockerfile:1
FROM node:26-alpine

LABEL org.opencontainers.image.title="abs-autoconverter" \
      org.opencontainers.image.description="Automatically convert Audiobookshelf books to single-file m4b" \
      org.opencontainers.image.source="https://github.com/upmcplanetracker/docker-absautoconverter"

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY index.js healthcheck.js ./
COPY src ./src

# /data holds FAILURE_PERSIST_PATH / CONVERSION_LOG_PATH when mounted
RUN mkdir -p /data && chown node:node /data
USER node

HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 CMD ["node", "healthcheck.js"]

ENTRYPOINT ["node", "index.js"]
