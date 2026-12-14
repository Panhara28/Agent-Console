# Follow-ups

Open items found during Phase 0 that are outside its scope. Move each one to a GitHub issue once the repo has a remote.

## DevOps: production compose and deploy workflow (human-owned files)

`deploy/` and `.github/workflows/deploy.yml` are protected from agent edits, so a human makes or approves these changes. Do this before the first deploy.

- [ ] **Separate env files for MySQL and the apps.** `deploy/docker-compose.yml` passes the same env file to `mysql` and to `api` / `worker`, so the app containers can read `MYSQL_ROOT_PASSWORD`. Give MySQL its own env file and give the apps only what they need. The worker must also not receive database or JWT secrets (BUILD_PROMPT section 5.3). Rated HIGH once the worker runs agents: must be fixed before Phase 3 ships.
- [ ] **`migrate` on a read-only filesystem.** The `migrate` service runs `npx prisma migrate deploy` with `read_only: true`. `npx` may try to write to its cache, and the api runtime image must include the Prisma CLI and `prisma.config.ts`. Call `node_modules/.bin/prisma migrate deploy` directly and make sure the Dockerfile ships what it needs.
- [ ] **`/ready` endpoint.** The api healthcheck calls `GET /ready`, which doesn't exist yet (Phase 0 only has `/health`). Add `/ready` (checks MySQL and Redis) before the first deploy.
- [ ] **`OWNER/REPO` placeholder.** Replace it in the image names in `deploy/docker-compose.yml`.
- [ ] **Apply `docs/deploy-yml.patch`** (`git apply docs/deploy-yml.patch`). It pins the `deploy.yml` actions to commit SHAs, moves every expression out of `run:` blocks into `env:` (fixes semgrep `run-shell-injection`, rated MEDIUM by the Phase 0 security review), and passes `TRIVY_USERNAME` / `TRIVY_PASSWORD` into the trivy container with `-e`, so the scan can actually log in to GHCR. Until it is applied, the semgrep step in the Security workflow fails on `deploy.yml`.
- [ ] **Pin the MySQL and Redis images by digest** (existing TODOs), in both `deploy/docker-compose.yml` and `docker-compose.dev.yml`.
- [ ] **Dockerfiles** for api and worker (multi-stage, pinned base, non-root, `HEALTHCHECK`, SBOM and provenance), as agreed in the Phase 0 plan.

## CI and security workflows

- [x] **Pin actions to commit SHAs** in `ci.yml`, `security.yml`, `claude.yml` and `claude-code-review.yml` (done in Phase 0).
- [ ] **Pin scanner images** (gitleaks, semgrep, trivy) in `security.yml` to versions or digests instead of `:latest`.

## Environment template

The agent's permission rules don't let it edit the env example file, so a human makes these changes:

- [ ] Add `MYSQL_HOST_PORT=3306` and `REDIS_HOST_PORT=6379` (used by `docker-compose.dev.yml`).
- [ ] Replace the `ANTHROPIC_API_KEY` line with `CLAUDE_CODE_OAUTH_TOKEN=change-me` (worker only, created with `claude setup-token`; never the web app or api).

## Repository setup

- [x] Create the GitHub repo and remote, add the `CLAUDE_CODE_OAUTH_TOKEN` secret, and turn on branch protection for `main`.

## Agent kit

- [ ] `.claude/agents/developer.md` and `.claude/agents/security-reviewer.md` still describe an Agent SDK worker that receives "the Anthropic key". Update them to the `AgentRunner` / `claude -p` design in BUILD_PROMPT.md, so the security reviewer checks for `--dangerously-skip-permissions`, a missing `--allowedTools` list, and treats `CLAUDE_CODE_OAUTH_TOKEN` as the only allowed model credential in the sandbox.
