# Follow-ups

Open items found during Phase 0 that are outside its scope. Move each one to a GitHub issue once the repo has a remote.

## DevOps: production compose and deploy workflow (human-owned files)

`deploy/` and `.github/workflows/deploy.yml` are protected from agent edits, so a human makes or approves these changes. Do this before the first deploy.

- [ ] **Separate env files for MySQL and the apps.** `deploy/docker-compose.yml` passes the same env file to `mysql` and to `api` / `worker`, so the app containers can read `MYSQL_ROOT_PASSWORD`. Give MySQL its own env file and give the apps only what they need. The worker must also not receive database or JWT secrets (BUILD_PROMPT section 5.3). Rated HIGH once the worker runs agents: must be fixed before Phase 3 ships.
- [ ] **`migrate` on a read-only filesystem.** The `migrate` service runs `npx prisma migrate deploy` with `read_only: true`. `npx` may try to write to its cache, and the api runtime image must include the Prisma CLI and `prisma.config.ts`. Call `node_modules/.bin/prisma migrate deploy` directly and make sure the Dockerfile ships what it needs.
- [x] **`/ready` endpoint.** Added in Phase 1b: `GET /ready` checks MySQL and Redis (2 s timeout each) and answers 200 or 503 without details.
- [ ] **`OWNER/REPO` placeholder.** Replace it in the image names in `deploy/docker-compose.yml`.
- [x] **Harden `deploy.yml`:** actions pinned to commit SHAs, expressions moved out of `run:` blocks into `env:`, and `TRIVY_USERNAME` / `TRIVY_PASSWORD` passed into the trivy container (applied by a human in `2c5cc54`).
- [ ] **Pin the MySQL and Redis images by digest** (existing TODOs), in both `deploy/docker-compose.yml` and `docker-compose.dev.yml`.
- [ ] **Dockerfiles** for api and worker (multi-stage, pinned base, non-root, `HEALTHCHECK`, SBOM and provenance), as agreed in the Phase 0 plan.
- [ ] **argon2 native binary in the api image.** `argon2` ships prebuilt binaries for common platforms and compiles from source otherwise (it did on macOS x64). Check that the api image's base (glibc or musl/Alpine) gets a prebuilt binary, or that the build stage has a compiler, and that `require("argon2")` works in the final image.

## CI and security workflows

- [x] **Pin actions to commit SHAs** in `ci.yml`, `security.yml`, `claude.yml` and `claude-code-review.yml` (done in Phase 0).
- [ ] **Pin scanner images** (gitleaks, semgrep, trivy) in `security.yml` to versions or digests instead of `:latest`.
- [ ] Review report withheld by GitHub's secret patterns (1 in 56 runs, PR #17): rerun; switch to artifacts with our own scan only if it recurs.

## Environment template

The agent's permission rules don't let it edit the env example file, so a human makes these changes:

- [x] Add `MYSQL_HOST_PORT=3306` and `REDIS_HOST_PORT=6379` (used by `docker-compose.dev.yml`).
- [x] Replace the `ANTHROPIC_API_KEY` line with `CLAUDE_CODE_OAUTH_TOKEN=change-me` (worker only, created with `claude setup-token`; never the web app or api).

## Repository setup

- [x] Create the GitHub repo and remote, add the `CLAUDE_CODE_OAUTH_TOKEN` secret, and turn on branch protection for `main`.

## Phase 1

The agent can't edit the env example file, so a human added these lines (commit 347f08a):

- [x] `WEB_ORIGIN=http://localhost:3000` (API CORS and Origin check; comma-separated; https only in production)
- [x] `TRUST_PROXY=false` with a comment: on the VPS, set the reverse proxy IP/CIDR as the API sees it (not `loopback` behind Docker port publishing); `true` is refused
- [x] `MIGRATE_DATABASE_URL=mysql://migrator:change-me@localhost:3306/agent_console` with a comment: migration user, owns DDL, used only by `prisma migrate deploy`; falls back to `DATABASE_URL` when unset
- [x] A comment on `DATABASE_URL`: runtime app user, data access only, SELECT and INSERT only on AuditLog (see `docs/deploy-notes.md`)
- [x] `JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are unused (sessions use opaque tokens). Remove them from `.env.example` and, if you like, from `ci.yml`.

Infrastructure:

- [ ] Create the `migrator` and `app` database users and apply the grants (`docs/deploy-notes.md`). Re-run the app grants after every migration that adds a table.
- [ ] `deploy/docker-compose.yml`: pass `MIGRATE_DATABASE_URL` to the `migrate` service only, and the app user's `DATABASE_URL` to `api`.
- [ ] Set `TRUST_PROXY` and `WEB_ORIGIN` (https, `console.` domain) on the VPS.
- [ ] **Set `NODE_ENV: production` for `api` (and `worker`) before the first deploy**, in `deploy/docker-compose.yml` or the future Dockerfiles. Nothing sets it today and it defaults to `development`, which turns off every production-only check at startup: https origins, the Redis password and the webhook secret (2a security review, second pass).

## Phase 1b requirements (from the 1a security review)

Done in Phase 1b (see `docs/plans/phase-1b.md`):

- [x] Every email write and lookup goes through `normalizeEmail` / the shared schemas. `User.email` uses a case- and accent-insensitive collation, so a path that skips normalisation could match the same row through a different rate-limit bucket.
- [x] Refresh rotation is atomic: `updateMany({ where: { id, rotatedAt: null } })` inside a transaction, with `count === 0` treated as reuse (revoke the session and audit it). Also check `session.revokedAt` and `session.expiresAt`, and cap the refresh token's `expiresAt` at the session's.
- [x] The `__Host-` refresh cookie is sent on every API request (`Path=/`), so never log request headers, cookies or request objects. (ESLint rule plus the log-hygiene canary e2e test.)

## Phase 1c (user management)

- [ ] **Sessions per user.** Logging in again doesn't revoke the browser's previous session, and there is no cap on sessions per user (low risk: tokens are server-generated, so there's no session fixation). Add a "my sessions" list with revoke and revoke-all, and revoke the session from the presented cookies on login. (1b security review #9.)
- [x] Changing your own password requires the current password and revokes all your sessions (the current one is replaced); nobody can change their own role or disable themselves. Done in Phase 1c.
- [x] Index on `User(role, disabledAt)`, so the admin lock no longer scans and locks the whole table (7,089 record locks before, 5 after, with 7,000 users; `admin-lock-scope.e2e-spec.ts`).
- [x] Forced password change on first login: `User.mustChangePassword`, set by `POST /users`; flagged sessions can use only `/auth/me` and `/auth/password` (plus the public refresh and logout). Done (`docs/plans/forced-password-change.md`). Follow-ups below.
- [x] **Bound how long a request waits for a row lock (before the first deploy).** Done in `fix/lock-wait-timeout` (3 s per-connection lock wait, 503 with `Retry-After`; see `docs/deploy-notes.md`). Measured locally (MySQL 8.4, PR #7): when another transaction holds the admin lock, `POST /users/:id/enable` waits for it until MySQL's `innodb_lock_wait_timeout` (default **50 s**), then answers **500** (P2010 / 1205). Lock held for 8 s: the request waited 8 s and got **500** (P2028), because Prisma's interactive-transaction timeout (5 s default) only fails the transaction's next query; it does not interrupt a query blocked on a lock. The same applies to every `FOR UPDATE` / `FOR SHARE` path: create, role change, disable, enable, login, password change. Not an indefinite hang, but long, and the wrong status. Fix: run `SET SESSION innodb_lock_wait_timeout = <a few seconds>` at the start of these transactions (or set it on every pool connection; don't change the server default), map 1205 and P2028 to 503 with `Retry-After` (not 500), and keep the value below Prisma's transaction timeout. Optionally add an HTTP server request timeout as a backstop. Test it with a held lock: the request ends within the bound, with 503, and writes nothing.
- [ ] **Give the password-change attempt back on a 503.** `POST /auth/password` counts an attempt (5 per user per 15 minutes) before its transaction, so a client that retries automatically during sustained database contention (honouring `Retry-After: 2`) can use up its attempts and be locked out of password changes for 15 minutes. Refund the attempt when the outcome is a database-busy error. Only matters while something holds the user's row lock for seconds (security review of `fix/lock-wait-timeout`, #4).
- [ ] **Non-controller routes:** none exist, and `http-surface.e2e-spec.ts` fails if one is added (raw `app.get`/`app.use`), because the access guard, the route scan and the pending-password-change sweep only see Nest controller routes. Route discovery still skips a controller wrapper without an instance; consider reporting that as a violation.
- [ ] **Admin "require password change" for an existing user** (`POST /users/:id/require-password-change`). When built: add the flag to the password-change compare-and-swap `where` (so a change verified before the admin acted can't clear it); revoke the target's sessions; add the flag to the actor re-checks in `admin-lock.ts` and `enable`, so a newly flagged admin can't act through a request that already passed the guard; and read the audit `changeRequired` value inside the password-change transaction (or from the compare-and-swap result) instead of from the read before it. Today the flag only ever goes from true to false on an existing row, and the plan's reasoning depends on that.
- [ ] **Initial passwords expire if unused** (for example 72 hours), checked at login: a flagged user whose initial password is older than the limit can't log in until an admin issues a new one. Needs a timestamp column (schema change), for example when the flag was set.
- [ ] **Admin password reset** for a flagged user who lost their initial password.
- [ ] `mustChangePassword` in `UserSummary` and the users list, for the Phase 4 users page.
- [ ] Phase 4 web: on a 403 with `code === "password_change_required"`, route to the change-password screen; read the flag from login and `/auth/me`.
- [ ] Binary collation on `User.email` if the app ever accepts non-ASCII (internationalised) email addresses. Until then emails are ASCII only (`EmailSchema`), and `email-collation.e2e-spec.ts` pins that the collation doesn't merge accepted addresses.
- [ ] From the 1b post-merge review: a separate minimum IPv6 prefix for `TRUST_PROXY` (LOW #2); folding hex IPv4-mapped addresses in the rate limiter (INFO #4).
- [ ] Rate limits on admin endpoints, and auditing denied (403) requests, are out of scope for 1c and not yet planned.
- [x] **Login racing a disable** (from the 1c security review): login now re-checks `disabledAt` under a row lock in the transaction that creates the session.
- [x] **Login racing a password change:** login re-checks the password hash under the same row lock and verifies again if it changed.
- [x] **Deadlock retries** (1b INFO #3): measured that a deadlock inside a raw query reaches Prisma 7 with the MariaDB adapter as `P2010` (driver error 1213), not `P2034`. `retryOnWriteConflict` now retries both, up to 3 tries with jitter (`write-conflict-retry.e2e-spec.ts`). Lock wait timeouts (1205) are not retried.
- [ ] From the review of the index and deadlock-retry PR (all optional, none reachable as a bug today):
  - Wrap login and password change in `retryOnWriteConflict` too. No deadlock path was found for either (every writer locks the user's row first), but any 1213 there would be a 500. A retry is safe: tokens, session and audit row are all in the transaction.
  - Login's second argon2 verify (only when the hash changed since the first check) runs under the user's row lock, inside the default 5 s interactive-transaction timeout. Consider an explicit timeout, or re-verifying outside the lock and looping once.
  - Password change's compare-and-swap is on hash equality, so a login that upgrades argon2 parameters at the same moment makes the change return 409 (the owner retries). Could compare by "current hash verifies" instead.
  - Login race tests cover only "the change commits first"; add the other order (login holds the row lock, a disable or password change waits, then revokes the new session).

## Phase 2 (GitHub App)

A human adds these to the env example file (the agent can't edit it):

- [x] `GITHUB_WEBHOOK_SECRET=` with a comment: api only; at least 32 characters in production (`openssl rand -hex 32`); empty turns webhooks off outside production.
- [x] For 2b: replace the old `GITHUB_APP_ID=000000` and `GITHUB_APP_PRIVATE_KEY_PATH` lines with empty `GITHUB_APP_ID=`, `GITHUB_APP_SLUG=` and `GITHUB_APP_PRIVATE_KEY_BASE64=` (api only; all three or none; base64 of the whole PEM file on one line). With the old lines the API refuses to start. (Done by a human in 2ef8cd2, merged with #15.)

Between 2a and 2b, on its own `chore/` branch:

- [x] **The Claude review jobs passed without posting a review.** The security review ended with its report as the final message and never ran `gh pr comment`; the code review plugin stops on draft and merged PRs, and almost every PR was marked ready only seconds before its merge. Now Claude runs in a read-only job and returns the report as structured output, and a second job posts it and fails if there is none.
- [x] **Review depth.** Both Claude reviews must read every changed file under `apps/`, `packages/`, `.github/workflows`, `.github/scripts`, `.claude/` and `deploy/` in full, or their check fails. The only exceptions are images (not SVG), fonts and PDFs under `apps/`, and Prisma's `migration_lock.toml`. Other unread files are a warning. The count comes from the execution log, and a hook refuses Claude's report (at most three times) while required files are unread. It shows that every line was opened, not how carefully it was reviewed.
- [x] **Ways around the required "Claude security review" check.** It now runs on fork PRs and fails with "external PR: needs manual review" instead of being skipped (GitHub counts a skipped check as passed), and the Security workflow can't be started by hand.
- [ ] **Enable "Require review from Code Owners" on `main` when a second reviewer joins.** Not before: GitHub doesn't let you approve your own PRs, so every PR touching the owned paths would be blocked. Until then nobody has to approve a PR that changes the review gate itself.
- [x] **Fork guard.** `fork-guard.yml` runs `main`'s copy on `pull_request_target`, never checks out PR code, and fails for PRs from outside this repo.
- [ ] **Make "Fork guard" a required check on `main`.** First allow `pull_request_target` for that one file (README, "Pull requests from forks"), then see it pass on a PR, then require it, then test it with a PR from a fork.
- [x] **Review gate: changed base branch.** A base change restarts both reviews, and the security check only passes for a PR to `main` whose base is the one that was reviewed. The review workflows don't run on `edited`, because a title edit would then skip the required check, which counts as a pass.
- [ ] **Review gate: workflow files from an old base.** GitHub takes a `pull_request` workflow from the PR's merge with its base, so a PR opened against a branch with weakened workflows could get green checks and then be pointed at `main`. It needs write access. Until the gate runs `main`'s copy of the workflows: after pointing a PR at `main`, push a new commit before merging. Do this before anyone else gets write access.
- [x] **Review gate: the verdict.** The security check fails on BLOCK, on any HIGH or CRITICAL finding, and when the verdict or the findings list is missing. Claude sets the severities itself, and a report with `status: incomplete` is only a warning when every required file was read. The verdict is still Claude's own: text in a PR that misleads it could get a PASS.
- [x] **Review gate: tags and stale merges.** A tag named `origin/main` could empty the diff that Claude reviews, so the review jobs delete all tags first. The scanners and CI now test the PR's own commit: its merge with an old base branch could lack the vulnerable file.
- [ ] **Review gate: config files after a base change.** The Claude action takes `.claude/` and `CLAUDE.md` from the base branch in the original event, so a restarted review has the old base's copies on disk. The workflow doesn't load the repo's settings, and the diff and the read check use the new base. A new commit clears it.
- [ ] **Review gate: root files.** `package.json`, `pnpm-workspace.yaml`, `turbo.json`, the ESLint config and `docker/` run or steer CI but aren't required reading, only a warning. Decide whether to add them.
- [ ] **Keep Claude's own token out of the commands it runs in the review jobs.** `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` does this, but on Linux it also needs a sandbox: without `bubblewrap` and `socat` every Bash call fails (tried on PR #11). Installing them takes `sudo apt-get` and a relaxed AppArmor setting on each run. Until then the tool rules are the only barrier; the known ways to print the token were denied when probed.

Before the webhook goes live:

- [ ] Rate and body-size limits for `/webhooks/github` at the reverse proxy (`docs/deploy-notes.md`).
- [ ] The separate-env-files item under "DevOps" above now also protects the webhook secret, and from 2b the App's private key: do it before either reaches the server.

Later:

- [ ] **Webhook secret rotation without downtime:** accept the current and the previous secret (for example `GITHUB_WEBHOOK_SECRET_PREVIOUS`), compare against both in constant time, and log which one matched so the old one can be removed.
- [ ] **Optional GitHub IP allowlist at the proxy** for `/webhooks/github`, from the `hooks` ranges in `https://api.github.com/meta`. The ranges change, so refresh them automatically. Defence in depth only: the signature stays the real check.
- [ ] **Link pull requests to runs (Phase 3):** nullable `PullRequest.runId` with the `Run` model. Link only when `headRepoGithubId` is the connected repository (a fork can use any branch name), and compare `headRef` exactly in code, because the database collation ignores case.
- [ ] Import the open pull requests when a repository is connected; until then only PRs with a new event show up.
- [ ] Handle `installation` (deleted, suspended) and `repository` (renamed, transferred) events. Today a removed installation simply goes quiet.
- [ ] Prune old `WebhookDelivery` rows (`receivedAt` is indexed). Keep them well past GitHub's redelivery window; after pruning, the ordering rules still stop an old event from changing newer state.
- [ ] Two `pull_request` events from the same second that arrive out of order can leave the older state until the next event (GitHub's timestamps have one-second precision). **Before Phase 3 or 5 uses `headSha` or `state` for an approval or a run link, re-read the PR from the GitHub API at that moment** instead of trusting the stored row (2a security review #1).
- [ ] Per-repository visibility: every signed-in user sees every connected repository, and its pull request titles, even when the repository is private on GitHub.
- [ ] **Before running the API on more than one host:** connecting a repository detects a concurrent disable by comparing this process's clock with the stored `updatedAt`. Hosts whose clocks differ could miss it and re-enable the repository. Use a revision counter on `Repository` (schema change, needs approval) or the database's clock on both sides.
- [ ] Prune old `CiCheck` rows. The pull request list returns only the newest run of each check, but MySQL still reads every run stored for the commits on the page.
- [ ] Check the installation's permissions again before each use of a write token (Phase 3 and 5). Today they are checked only when a repository is connected, so a permission added later goes unnoticed.

## Phase 3/4 (jobs and clients)

A human changes these in the env example file (the agent can't edit it):

- [x] Before 3e: replace the `CLAUDE_CODE_OAUTH_TOKEN` line with an empty `ANTHROPIC_API_KEY=` and a comment: model gateway only; never the api, worker, web app or sandbox. The CI secret `CLAUDE_CODE_OAUTH_TOKEN` in GitHub stays as it is for now.
- [x] `TOKEN_ENCRYPTION_KEY`: use an empty value. The placeholder isn't a valid key (`docs/plans/phase-3.md`).

- [x] **`Idempotency-Key` support** (PR 3a): the table, the service and the header, as designed in `docs/plans/phase-3.md`. The first endpoint that requires it is the security review start in 3b.
- [x] **Agent files corrected** (approved 2026-12-16): `.claude/agents/developer.md` and `.claude/agents/security-reviewer.md` now say the sandbox gets only a per-job gateway credential.
- [x] **Prune expired `IdempotencyKey` rows** (3b, with the queue sweeper, in small batches by id; `expiresAt` is indexed). Done in `job-sweeper.service.ts`.
- [ ] Add an empty `WORKER_API_TOKEN=` to the env example file, with a comment: api and worker only; at least 32 characters; empty turns agent jobs off.
- [ ] Block `/internal/` at the reverse proxy before the 3b API is deployed (`docs/deploy-notes.md`).
- [x] **Before 3e:** prune old `JobEvent` rows and `Job.rawResult`: 30 days after the job ended (`job-sweeper.service.ts`).
- [x] **Queued reviews of a user who loses the operator role** are cancelled too (`user_role_lost`).
- [x] **Queued reviews of a disabled user** are cancelled (`user_disabled`; 3b security review #5). A review that is already running goes on.
- [x] 3c: the worker cuts `rawResult` with `jsonBytes` to `MAX_RAW_RESULT_BYTES`, and stops sending logs before `MAX_JOB_EVENTS`.
- [x] Add `WORKER_API_URL=http://localhost:4000` to the env example file, with a comment: worker only; the API's origin, without a path.
- [x] 3e-2: the prompt (`apps/sandbox/kit/security-review.md`) asks for at most `MAX_FINDINGS_PER_JOB` (200) findings, most severe first, in one fenced `json` block that matches `ReviewResultSchema`.
- [ ] 3e: replace the handwritten stream-json fixtures (`apps/worker/test/fixtures`) with recordings of the pinned CLI, or confirm that they match.
- [x] 3e: a subagent's calls count towards the 60-turn limit (decided 2026-12-16). The worker counts them, because the CLI doesn't. Look at the number again after the smoke test.
- [ ] Before jobs are turned on: `stop_grace_period: 60s` and `NODE_ENV: production` for the worker in `deploy/docker-compose.yml` (`docs/deploy-notes.md`).
- [ ] Add the gateway's variables to the env example file (a human; gateway only): `GATEWAY_CONTROL_TOKEN=` (at least 32 characters, shared with the broker), `GATEWAY_CONTROL_SOCKET=/run/gateway/control.sock` and `GATEWAY_PORT=4200`. `ANTHROPIC_API_KEY` is there already.
- [ ] Add the broker's variables to the env example file (a human; broker only): `BROKER_TOKEN=`, `BROKER_PORT=4300`, `BROKER_TLS_CERT=`, `BROKER_TLS_KEY=`, `GATEWAY_CONTAINER=` and `SANDBOX_IMAGE=` (by digest), plus `GATEWAY_CONTROL_TOKEN` and `GATEWAY_CONTROL_SOCKET` as for the gateway.
- [ ] `deploy.yml` builds `api` and `worker` from `apps/<service>/Dockerfile`, but `apps/api/Dockerfile` doesn't exist yet (the worker's was added in 3e-2). A human adds `gateway`, `broker` and `sandbox` to its matrix once the sandbox VM is approved, and the compose services for the VM to `deploy/`.
- [ ] `.dockerignore` was added in 3e-2. Check that the api's image, when it is written, needs nothing it leaves out.
- [ ] 3e: list the Redis commands and keys the worker's restricted user needs, and test with that user.
- [x] 3d: the live stream must not present the findings of an unfinished or failed job as results: `JobEvent` holds them too. They are marked `provisional`, and the end of the run comes from the `Run` row.
- [ ] Phase 4 web: close the event stream when a `run` message says `succeeded` or `failed`. On a 401, refresh the session once, then open a new stream. `EventSource` can't send `Last-Event-ID` on a new stream: use `fetch` to resume there, or skip the events already shown by their `id`.
- [ ] Load test with 100 viewers of one run (BUILD_PROMPT). Each makes three small database reads per change, and every 5 seconds. Include viewers who keep replaying the largest possible run (about 40 MB) from the start, and decide whether opening streams needs a limit per minute (3d security review #5, LOW).
- [x] 3e-3: daily budgets of $30 per repository and $50 in total, by UTC day, enforced by the API under the one-row `BudgetLock` (`apps/api/src/jobs/budgets.ts`). Queued and running jobs, and jobs without a final cost, count their $5 cap.
- [x] 3e-3: the cost comes from the gateway, through the broker's end line. `Job.costFinal` says whether the gateway knew it; a job the API ended has `costFinal` false and counts its whole cap.
- [ ] 3e-3 local only (2026-12-18): the sandbox VM, the private CA for the broker's TLS, and the VM's services in `deploy/` come later, by a human. Until then jobs run only on a developer's machine, with runc, for trusted repositories (`docs/local-sandbox.md`).
- [ ] After the smoke test: look at the turns and cost of a real review of the test repository, and at the 60-turn limit again.
- [ ] 3e-3 security review #1 (LOW): the API takes `costUsd` and `costFinal` as the worker reports them, so a compromised worker or broker could report $0 and get past the daily budgets. Both already hold more (the broker has the Docker socket). Later: have the gateway's count reach the API without passing through the worker, or clamp the stored cost to the job's cap.
- [ ] 3e-3 security review #2 (LOW): the worker takes the last of any number of `result` lines; optionally fail a stream with more than a few.
- [ ] **`Idempotency-Key` on `POST /users`.** Left out on purpose: hashing the body would store a fast, crackable hash of the initial password. A retried create still answers 409 "email taken" for a user that was in fact created. It needs a keyed hash (HMAC with a server secret) or a hash that leaves the password out.
- [ ] Phase 4 web: generate the key when the user submits, and reuse it when retrying after a 503 or a 409 `idempotency_in_flight` (honouring `Retry-After`), a 504 or a network error.

## Phase 4 (web)

- [ ] **Single-flight refresh across tabs with the Web Locks API.** Refresh-token reuse detection revokes the whole session, so two tabs refreshing with the same token at once would log the user out. Wrap the refresh call in `navigator.locks.request("ac-refresh", …)`; inside the lock, first retry the original request (another tab may already have refreshed, and the new cookies are shared), and only call `POST /auth/refresh` if it still gets 401. Within one tab, share a single in-flight refresh promise.

## Dependencies

- [ ] Remove the `effect` override from `pnpm-workspace.yaml` when a stable Prisma release depends on effect ≥3.22.x. (Prisma 7.10.1 pins effect 3.20.0, which has GHSA-7589-6fvf-x4pw; the override pins 3.22.6.)

## Phase 4 (from the 4a-3 security review)

- [ ] LOW: an approver can ignore findings from a review they started. Decide with Phase 5's separation of duties whether that needs a second person, at least for critical and high findings.
- [ ] INFO: `GET /findings` has no index for its filters with id order. Consider `(repositoryId, id)` when the Findings page ships (a schema change, so it needs approval).
