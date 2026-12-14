# Follow-ups

Open items found during Phase 0 that are outside its scope. Move each one to a GitHub issue once the repo has a remote.

## DevOps: production compose and deploy workflow (human-owned files)

`deploy/` and `.github/workflows/deploy.yml` are protected from agent edits, so a human makes or approves these changes. Do this before the first deploy.

- [ ] **Separate env files for MySQL and the apps.** `deploy/docker-compose.yml` passes the same env file to `mysql` and to `api` / `worker`, so the app containers can read `MYSQL_ROOT_PASSWORD`. Give MySQL its own env file and give the apps only what they need. The worker must also not receive database or JWT secrets (BUILD_PROMPT section 5.3). Rated HIGH once the worker runs agents: must be fixed before Phase 3 ships.
- [ ] **`migrate` on a read-only filesystem.** The `migrate` service runs `npx prisma migrate deploy` with `read_only: true`. `npx` may try to write to its cache, and the api runtime image must include the Prisma CLI and `prisma.config.ts`. Call `node_modules/.bin/prisma migrate deploy` directly and make sure the Dockerfile ships what it needs.
- [ ] **`/ready` endpoint.** The api healthcheck calls `GET /ready`, which doesn't exist yet (Phase 0 only has `/health`). Add `/ready` (checks MySQL and Redis) before the first deploy.
- [ ] **`OWNER/REPO` placeholder.** Replace it in the image names in `deploy/docker-compose.yml`.
- [ ] **Shell injection in `deploy.yml`.** semgrep `run-shell-injection` at the "Scan image (trivy)" step: `${{ steps.img.outputs.name }}` and `${{ github.ref_name }}` are expanded straight into `run:`. Pass them through `env:` and use `"$VAR"`. Rated MEDIUM by the Phase 0 security review: fix it before `deploy.yml` is ever triggered.
- [ ] **Pin actions in `deploy.yml` to commit SHAs** (semgrep `github-actions-mutable-action-tag`), and pin the MySQL and Redis images by digest (existing TODOs), in both `deploy/docker-compose.yml` and `docker-compose.dev.yml`.
- [ ] **Dockerfiles** for api and worker (multi-stage, pinned base, non-root, `HEALTHCHECK`, SBOM and provenance), as agreed in the Phase 0 plan.

## CI and security workflows

- [ ] **Pin actions to commit SHAs** in `ci.yml`, `security.yml`, `claude.yml` and `claude-code-review.yml`. semgrep runs with `--error`, so these findings fail the Security workflow until they are fixed.
- [ ] **Pin scanner images** (gitleaks, semgrep, trivy) in `security.yml` to versions or digests instead of `:latest`.

## Environment template

- [ ] Add `MYSQL_HOST_PORT=3306` and `REDIS_HOST_PORT=6379` (used by `docker-compose.dev.yml`) to the env example file. The agent's permission rules don't let it edit that file.

## Repository setup

- [ ] Create the GitHub repo and remote, add the `ANTHROPIC_API_KEY` secret, and turn on branch protection for `main` with required checks.
