# Built from the repo root: docker build -f apps/sandbox/Dockerfile .
FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "sandbox..." \
 && pnpm --filter "sandbox..." build \
 && pnpm --filter "sandbox" deploy --prod --legacy /out \
 && rm -rf /out/src /out/*.test.* /out/test

# The pinned CLI, each package checked against the lockfile's hash.
FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b AS cli
WORKDIR /cli
COPY apps/sandbox/kit/cli/package.json apps/sandbox/kit/cli/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && ./node_modules/.bin/claude --version

FROM node:22.21.0-bookworm-slim@sha256:f9f7f95dcf1f007b007c4dcd44ea8f7773f931b71dc79d57c216e731c87a090b
# No setuid programs: nothing in the container can gain privileges.
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
 && groupadd --gid 10001 agent && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin agent
ENV NODE_ENV=production \
    HOME=/tmp \
    PATH=/opt/claude/node_modules/.bin:$PATH \
    CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    DISABLE_AUTOUPDATER=1 \
    DISABLE_TELEMETRY=1 \
    DISABLE_ERROR_REPORTING=1
COPY --from=cli --chown=root:root /cli /opt/claude
COPY --from=build --chown=root:root /out /app
COPY --chown=root:root apps/sandbox/kit/system-prompt.md apps/sandbox/kit/security-review.md apps/sandbox/kit/explain-finding.md apps/sandbox/kit/plan-fix.md apps/sandbox/kit/implement-fix.md apps/sandbox/kit/agents.json /opt/kit/
COPY --chown=root:root apps/sandbox/kit/managed-settings.json /etc/claude-code/managed-settings.json
WORKDIR /work
USER agent
# One job, then gone: the broker watches the process, so there is nothing to probe.
HEALTHCHECK NONE
ENTRYPOINT ["node", "/app/dist/main.js"]
