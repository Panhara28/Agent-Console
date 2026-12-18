# Built from the repo root: docker build -f apps/broker/Dockerfile .
FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "broker..." \
 && pnpm --filter "broker..." build \
 && pnpm --filter "broker" deploy --prod --legacy /out \
 && rm -rf /out/src /out/*.test.* /out/test

# The static docker CLI. Only the broker has it, and the socket comes in through group_add.
FROM docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker

FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b
ENV NODE_ENV=production
WORKDIR /app
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build --chown=root:root /out /app
USER node
EXPOSE 4300
# TCP only: the port serves TLS with a private CA, and /health needs nothing else.
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD ["node", "-e", "require('node:net').connect(Number(process.env.BROKER_PORT || 4300), '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"]
CMD ["node", "dist/main.js"]
