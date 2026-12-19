# Built from the repo root: docker build -f apps/gateway/Dockerfile .
FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "gateway..." \
 && pnpm --filter "gateway..." build \
 && pnpm --filter "gateway" deploy --prod --legacy /out \
 && rm -rf /out/src /out/*.test.* /out/test

FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=root:root /out /app
# A folder for the control socket, for a volume shared with the broker only: a volume mounted
# here starts with this owner.
RUN mkdir -p /run/ac-gateway && chown node:node /run/ac-gateway && chmod 0750 /run/ac-gateway
USER node
EXPOSE 4200
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.GATEWAY_PORT || 4200) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The heap stays below the container's memory limit (512 MB, docs/deploy-notes.md), so a flood
# of requests ends in refusals, not in the kernel killing the process mid-job.
CMD ["node", "--max-old-space-size=384", "dist/main.js"]
