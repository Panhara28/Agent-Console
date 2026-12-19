# Agent Console starter

The build prompt plus the SOP, security review and DevOps setup for **Agent Console**, a web app where you run Claude development agents with buttons instead of chat.

## What's here

| File                               | Purpose                                                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUILD_PROMPT.md`                  | The full spec and phased plan that Claude builds from: stack, architecture, data model, 8 phases with acceptance criteria, security and DevOps requirements                     |
| `CLAUDE.md`                        | The SOP, adjusted for this pnpm + Turborepo monorepo (Next.js, NestJS, `claude -p` worker)                                                                                      |
| `.claude/agents/`                  | planner, developer, test-runner, security-reviewer (with AI-agent and GitHub App checks added), devops-engineer                                                                 |
| `.claude/skills/`                  | feature-workflow, security-audit, release, hotfix                                                                                                                               |
| `.claude/hooks/` + `settings.json` | Guardrails: pnpm commands allowed, `prisma migrate deploy` / `reset` blocked, secrets and deploy files protected                                                                |
| `.github/workflows/`               | CI (lint, typecheck, test, build, API e2e with MySQL and Redis, Playwright), Security, `@claude`, Claude code review, Deploy (api and worker go to the VPS; web goes to Vercel) |
| `deploy/`                          | Production compose file (api, worker, MySQL, Redis, plus a one-off migrate job), `deploy.sh` with migrations and auto-rollback                                                  |

## Start

```bash
mkdir agent-console && cd agent-console && git init
cp -R /path/to/agent-console-starter/. .
chmod +x .claude/hooks/*.sh deploy/deploy.sh
printf '.env\n.env.*\n!.env.example\nsecrets/\n.claude/logs/\n.claude/settings.local.json\nnode_modules/\n.turbo/\n.next/\ndist/\n' > .gitignore
git add -A && git commit -m "chore: add agent SOP, security and DevOps kit"
claude
```

Then type:

> Read BUILD_PROMPT.md and CLAUDE.md. Start with Phase 0 using the feature-workflow skill. Show me the plan and wait for my approval before writing code.

Run one phase per PR. After each merge, type `Continue with the next phase of BUILD_PROMPT.md`.

## Before Phase 3 (the agent worker)

Phase 3 is the riskiest part, because it runs an AI agent with GitHub access. Make sure:

- Claude's sandbox design (gVisor, Sysbox, or a separate host) is reviewed and approved by you
- the GitHub App has only the permissions listed in BUILD_PROMPT.md section 5
- branch protection on `main` is on, so the agent can never merge

GitHub setup (secrets, branch protection, environments) and server setup are the same as in the original kit's README.

## Local development

### Requirements

- Node.js 22.12 or newer on the 22.x line (`.nvmrc` says `22`)
- pnpm, pinned through `packageManager` in `package.json`. Run `corepack enable pnpm`, then `corepack install` in the repo root. If corepack fails (the one bundled with older Node 22 releases has a signing-key bug), run `npm install -g corepack@latest` first.
- Docker, for MySQL and Redis

### Layout

| Path              | What it is                                |
| ----------------- | ----------------------------------------- |
| `apps/web`        | Next.js (App Router) dashboard            |
| `apps/api`        | NestJS API, Prisma (MySQL)                |
| `apps/worker`     | Agent job runner (ES module)              |
| `apps/gateway`    | Model gateway for the sandboxes (3e)      |
| `apps/broker`     | Starts one sandbox per job (3e)           |
| `apps/isolation`  | Sandbox isolation suite (CI, gVisor)      |
| `apps/sandbox`    | The sandbox image: extractor and kit (3e) |
| `packages/shared` | zod schemas and types shared by all apps  |

### First run

```bash
pnpm install --frozen-lockfile
cp .env.example .env            # then edit the values
docker compose -f docker-compose.dev.yml up -d
pnpm build
```

If MySQL or Redis already run on your machine, set `MYSQL_HOST_PORT` / `REDIS_HOST_PORT` before `docker compose up`, and change `DATABASE_URL` / `REDIS_URL` to match.

### Commands (from the repo root)

| Command                                                                  | What it does                                                                                           |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`              | Runs the task in every package through Turborepo                                                       |
| `pnpm --filter api test:e2e`                                             | API end-to-end tests (Supertest)                                                                       |
| `pnpm --filter web test:e2e`                                             | Web end-to-end tests (Playwright). Run `pnpm --filter web exec playwright install chromium` once first |
| `pnpm --filter api prisma validate`                                      | Checks the Prisma schema                                                                               |
| `pnpm --filter api prisma migrate dev`                                   | Creates or applies migrations on a **local** database                                                  |
| `pnpm --filter api db:grants --database … --app-user … --migrate-user …` | Prints the GRANT SQL for the two database users (after `pnpm --filter api build`)                      |
| `pnpm --filter api admin:create`                                         | Creates the first admin account (see "Sign-in and sessions" below)                                     |
| `pnpm format`                                                            | Formats the repo with Prettier                                                                         |

Health endpoints: api `GET http://localhost:4000/health` (liveness) and `GET http://localhost:4000/ready` (MySQL and Redis reachable; 503 otherwise), worker `GET http://localhost:4100/health`.

### Web e2e tests locally

The web tests run the real API against the same test database and Redis as the API e2e tests. Set them up and export `DATABASE_URL` and `REDIS_URL` as in the next section, then run `pnpm --filter web test:e2e`. The run creates users, repositories and runs, and marks every unfinished job as failed, so give it a database of its own (for example `agent_console_web_test`, migrated the same way).

The web app finds the API at `NEXT_PUBLIC_API_URL` (default `http://localhost:4000`; a deployment on Vercel must set it). The API must list the web app's origin in `WEB_ORIGIN`, and the two must share a registrable domain, or the session cookies aren't sent.

### API e2e tests locally

The e2e tests write to a real database and refuse any database whose name doesn't end in `_test`. They also need Redis (login rate limits); each test app uses its own Redis key prefix and deletes its keys afterwards.

1. `docker compose -f docker-compose.dev.yml up -d` creates `agent_console_test` on a new volume. On an existing volume, create it once as root: `CREATE DATABASE agent_console_test;`
2. Use the root user for the test database: the privilege test creates a temporary restricted user, and `migrate dev` needs to create a shadow database.

   ```bash
   export DATABASE_URL="mysql://root:change-me@127.0.0.1:3306/agent_console_test"
   export REDIS_URL="redis://:change-me@127.0.0.1:6379"   # REDIS_PASSWORD from docker-compose.dev.yml
   pnpm --filter api prisma migrate dev     # applies migrations to the test database
   pnpm --filter api test:e2e
   ```

### API access rules

- Every route declares `@Public()`, `@Authenticated()` or `@Roles(...)`. A route with no rule is refused (deny by default), and a unit test fails the build if one exists. Roles have no hierarchy; operator routes use `OPERATOR_ROLES` (operator, approver, admin).
- Every state-changing route has `@Audited(action)` and writes an `AuditLog` row with `AuditService.record`, inside the same transaction as the change.
- POST, PUT, PATCH and DELETE requests must send `Content-Type: application/json` and an `Origin` listed in `WEB_ORIGIN`.
- `AuditLog` is append-only: the runtime database user can only INSERT and SELECT on it. See `docs/deploy-notes.md`.

### Idempotency-Key

Endpoints that start a job require an `Idempotency-Key` header: one UUID per user action, reused on every retry of that action (today: `POST /repositories/:id/security-reviews`).

- A repeated request gets the first answer again; nothing runs or is audited twice. Keys belong to one user and one route, and last 24 hours.
- 400: the key is missing or not a UUID. 422 `idempotency_key_reused`: the key was used for a different request. 409 `idempotency_in_flight` with `Retry-After`: the first request is still running, so retry with the same key.
- A request that fails leaves no key behind, so the same key can be retried.
- In code: take the key with `@RequiredIdempotencyKey()` and make the whole change inside `IdempotencyService.run`. Don't use it on an endpoint whose body holds a secret, because a hash of the body is stored.

### Sign-in and sessions

- `POST /auth/login` (email and password), `POST /auth/refresh`, `POST /auth/logout` (all with a JSON body, `{}` for refresh and logout) and `GET /auth/me`. `GET /audit-logs` is admin-only.
- Sessions use two opaque tokens in `__Host-` cookies (HttpOnly, Secure, SameSite=Strict, Path=/): an access token for 15 minutes and a refresh token that rotates on every refresh. A session ends 7 days after login, whatever happens. Only SHA-256 hashes of tokens are stored.
- Presenting a refresh token that was already exchanged revokes the whole session (`auth.refresh_reuse_detected` in the audit log). The web app must refresh one request at a time across tabs (Phase 4).
- Passwords are hashed with argon2id (19 MiB, 2 iterations). Login is limited to 5 attempts per account and 20 per IP address per 15 minutes; see `docs/deploy-notes.md` for the lockout trade-off.
- Create the first admin with the CLI. It reads `DATABASE_URL`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12 to 128 characters; there is no default) and prints only the new user's id:

  ```bash
  pnpm --filter api build
  read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD   # typed, not echoed or saved in shell history
  ADMIN_EMAIL=you@example.com pnpm --filter api admin:create
  unset ADMIN_PASSWORD
  ```

### User management

All of these need an admin session except `POST /auth/password`, which any signed-in user can call. Bodies are JSON and strict (unknown fields give 400); every change writes an audit row in the same transaction.

| Endpoint                  | What it does                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /users`              | Lists users, oldest first. Query: `cursor` (a user id), `limit` (1 to 100, default 50), `role`, `status` (`active` or `disabled`). Returns `{ items, nextCursor }`.                                              |
| `POST /users`             | Creates a user: `{ email, role, password }`. The admin sets the initial password and hands it over outside the app; the user must change it on first login (see below). 409 if the email exists in any spelling. |
| `PATCH /users/:id/role`   | Changes a role: `{ role }`. Applies on the user's next request (no new login needed). Changing to `viewer` also cancels the user's queued reviews. Your own role: 403.                                           |
| `POST /users/:id/disable` | Disables an account, revokes all its sessions at once and cancels its queued reviews. Yourself: 403. Body `{}`.                                                                                                  |
| `POST /users/:id/enable`  | Re-enables an account. The user must log in again; old sessions stay revoked. Body `{}`.                                                                                                                         |
| `POST /auth/password`     | Changes your own password: `{ currentPassword, newPassword }`. 5 attempts per 15 minutes (429 with `Retry-After`). A wrong current password is 403. Revokes all your sessions and sets new cookies (204).        |

**Forced password change.** A user created with `POST /users` has `mustChangePassword: true`. They can sign in (`POST /auth/login` returns it in the body, and so does `GET /auth/me`), but until they change the admin-chosen password with `POST /auth/password` every other authenticated route answers `403` with exactly `{ "statusCode": 403, "error": "Forbidden", "message": "Password change required", "code": "password_change_required" }` (shared schema `PasswordChangeRequiredErrorSchema`), for every role including admin. 403 rather than 401, so the web client doesn't start a refresh loop; it should route to the change-password screen on that `code`. `POST /auth/refresh` and `POST /auth/logout` keep working. The check is in `AccessGuard` and is deny by default: a route is open to such a session only if its handler carries `@AllowPendingPasswordChange()` (today `GET /auth/me` and `POST /auth/password`; a unit test pins that list and the route scan rejects the marker anywhere else). A successful change clears the flag in the same update that replaces the hash. The first admin created with the CLI is not forced. Role changes, disabling and re-enabling never touch the flag, and a flagged admin still counts as an active admin for the last-admin rule. Audit rows record `changeRequired` in the `user.created` and `user.password_changed` metadata. Denied requests aren't audited.

There is always at least one active admin: demoting or disabling the last one gives 409, even when two admins act on each other at the same moment (the change runs under a row lock on the active admins). Repeating a change that is already in place is a 200 with no audit row.

If the database is busy (a row lock held for more than 3 s, an expired transaction, or a deadlock that persists after retries), any endpoint answers `503` with `Retry-After: 2` and writes nothing; clients should retry after that delay. See `docs/deploy-notes.md`.

**Email addresses are ASCII only.** Emails are trimmed, lowercased and NFKC-normalised, then must match a plain ASCII pattern (no accents or internationalised addresses). That keeps the database's case- and accent-insensitive collation from treating two different accepted addresses as one account. Accepting non-ASCII addresses would need a binary collation on `User.email` first (see `docs/follow-ups.md`).

### GitHub webhooks

- `POST /webhooks/github` receives the GitHub App's webhooks. It has no session: the `X-Hub-Signature-256` HMAC (`GITHUB_WEBHOOK_SECRET`) is checked in constant time before anything parses the body. Bad signature: 401. Over 1 MB: 413. Compressed: 415. No secret configured: 503 (the API refuses to start without one in production).
- It answers `{"status": "processed" | "duplicate" | "ignored"}`. Deliveries are unique by delivery id **and** body hash, because GitHub's signature doesn't cover the delivery id. Events for repositories that aren't connected, or that are disabled, are ignored and leave no trace.
- Handled events: `pull_request`, `workflow_run`, `check_suite` (CI apps other than GitHub Actions) and `deployment_status`. An event older than the stored state is not applied (GitHub's pull request timestamps have one-second precision, so two events from the same second can't be ordered).
- `@SkipCsrf()` is only allowed on a handler that also carries `@UseGuards(WebhookSignatureGuard)`; a unit test fails the build otherwise.
- Test fixtures are real GitHub payloads (`apps/api/test/fixtures/github`). To try it with a real App, see `docs/github-app-smoke-test.md`.

### Connected repositories

| Endpoint                              | Who                | What it does                                                                                                                                         |
| ------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /repositories`                  | admin              | Connects a repository: `{ owner, name }`. Calling it again refreshes a renamed or reinstalled repository and re-enables a disabled one (always 200). |
| `POST /repositories/:id/disable`      | admin              | Stops processing its webhooks and keeps its data. Body `{}`.                                                                                         |
| `GET /repositories`                   | any signed-in user | Oldest first. Query: `cursor`, `limit` (1 to 100, default 50), `status` (`active` or `disabled`).                                                    |
| `GET /repositories/:id/pull-requests` | any signed-in user | Highest number first, with `ciStatus` and `fromFork`. Query: `cursor` (a pull request number), `limit`, `state` (`open`, `closed` or `merged`).      |

- **Settings:** `GITHUB_APP_ID`, `GITHUB_APP_SLUG` (the name in the App's `github.com/apps/` URL) and `GITHUB_APP_PRIVATE_KEY_BASE64` (the whole downloaded key file in base64, on one line). Set all three or none. Production requires them; elsewhere connecting answers 503 without them.
- **Not installed:** 404 with `code: "github_app_not_installed"` and an `installUrl`. GitHub gives the same answer for a repository that doesn't exist and for the old name of a renamed one.
- **Wrong access:** 409 that lists what to change. The installation's permissions must be exactly those in BUILD_PROMPT.md section 5.4 (`apps/api/src/github/installation-rules.ts`), no more and no fewer. A suspended installation is also 409. This is checked when connecting, not afterwards.
- **Disabled or reconnected by someone else meanwhile:** 409; try again.
- **GitHub unreachable or refusing the App's key:** 502; the log has the status, never the credentials.
- `apps/api/src/github/github-app.client.ts` is the only file that talks to GitHub: fixed host, no redirects, 5 s per call, no retries. Tokens cover one repository and only its metadata, and are never stored.
- **`ciStatus`** is worked out from the head commit's newest run of each workflow (or app) and trigger: `failure` if any failed (or was cancelled), else `pending` if any is still running, else `success`. `none` means nothing has reported.
- Only pull requests with an event since the repository was connected show up.

### Security reviews and runs

| Route                                     | Who                       | What                                                                                                            |
| ----------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST /repositories/:id/security-reviews` | operator, approver, admin | Queues a review of the default branch: 202 with the run. Needs an `Idempotency-Key`. Body `{}`.                 |
| `GET /runs`                               | any signed-in user        | Newest first. Query: `cursor`, `limit` (1 to 100, default 50), `repositoryId`, `status`.                        |
| `GET /runs/:id`                           | any signed-in user        | One run, with its status, commit, cost and failure reason.                                                      |
| `GET /runs/:id/findings`                  | any signed-in user        | Query: `cursor`, `limit`, `severity`, `status`. The text is untrusted model output: show it as plain text only. |
| `GET /runs/:id/events`                    | any signed-in user        | Live updates as server-sent events (see below).                                                                 |

- Limits (`apps/api/src/jobs/job-policy.ts`): one active review per repository (409 `review_already_active`); three active per user and ten started per hour (429 `review_limit_reached`). Daily budgets, by UTC day: $30 per repository and $50 in total (429 `review_limit_reached`). A queued or running job counts its $5 cap, an ended one its final cost, or its cap when the cost isn't final.
- `APPROVAL_SEPARATION_OF_DUTIES` (API only; `true` by default) stops the person who asked for a fix plan from approving it. Set `false` only for a team of one: the audit row of such an approval says `selfApproved`. Plans nobody decides expire after 7 days.
- `WORKER_API_TOKEN` (at least 32 characters) is shared by the API and the worker. Without it agent jobs are off: starting a review answers 503. The worker also needs `BROKER_URL` and `BROKER_TOKEN` to take jobs: without `BROKER_URL` it logs that agent jobs are off. Outside development and tests the broker URL must be HTTPS, with our CA in `BROKER_CA_FILE`.
- A job row commits first and its id goes to BullMQ afterwards. Every 30 seconds a sweeper in the API adds jobs the queue missed, fails jobs whose worker stopped reporting or that no worker started within two hours, and deletes expired idempotency keys, and the events and raw answers of jobs that ended 30 days ago.
- `/internal/jobs/:id/start`, `/source-token` and `/events` are for the worker only (`@WorkerOnly()`, a bearer token). They never look at a session, and the reverse proxy must block `/internal/`.

**Live updates** (`GET /runs/:id/events`, `apps/api/src/runs/run-stream.service.ts`):

- Each message is JSON in `data:` and matches `RunStreamMessageSchema` in `packages/shared`: `run`, `stage_changed`, `log` or `finding`. Log and finding text is untrusted: show it as plain text only.
- `run` is the run as it is now. It comes first, again whenever the run changes, and last with the status `succeeded` or `failed`. The client must then close the stream, because an `EventSource` would connect again.
- A `finding` is always `provisional`: a run that fails has no findings. The results are at `GET /runs/:id/findings`, once the run has succeeded.
- **Resuming:** browsers reconnect by themselves and send `Last-Event-ID`, and the stream continues after that event. Without it, it starts from the beginning.
- **Access:** the session is looked up before every read, and at least every 5 seconds. The stream ends when the session is revoked, the user is disabled or must change the password, or the access token expires (15 minutes) or is replaced by a refresh. Reconnecting with a valid session resumes it. A 401 means: refresh first, then open a new stream.
- **Limits:** 10 open streams per user (429 `too_many_streams`) and 500 per API process (503). A client that reads nothing for 20 seconds is cut off. One that reads slowly can take that much longer to notice a revoked session, but gets nothing that was stored after it.

**What the worker does** (`apps/worker`), one job at a time:

1. Takes a job id from the queue and starts the job, which gives it a lease. Every report renews the lease.
2. Gets a GitHub token for this one repository, reads the commit's file list, downloads the source as a tarball and revokes the token. It follows one redirect, only to `codeload.github.com`, without the `Authorization` header. It never unpacks the source or runs git.
3. Hands the source to an `AgentRunner`. Its sandbox unpacks the source, compares every path and blob hash with GitHub's list, then runs the agent. The runner is `BrokerRunner` (`apps/worker/src/agent/broker-runner.ts`): it sends the job to the broker, which starts one sandbox for it. The job's cost is the gateway's count, not the CLI's. While the broker is busy the worker leaves the job queued.

To run jobs on your own machine (runc, **trusted repositories only**), follow `docs/local-sandbox.md`. The isolation suite under gVisor runs in CI (`.github/workflows/isolation.yml`, `apps/isolation`). 4. Accepts exactly one JSON block with findings. Anything else fails the job and keeps the raw answer, which is never in the log that viewers see. A job also fails at its turn, cost or time limit, or when the source doesn't match the list.

- Worker settings: `WORKER_API_TOKEN` (empty: jobs are off), `WORKER_API_URL` (the API's origin on the private network, such as `http://api:4000`) and `REDIS_URL`. With jobs on, `NODE_ENV` is required too, and except in development and tests the worker refuses to start if its environment has a database, GitHub App, webhook or Anthropic secret.
- Submodules and Git LFS content can't be reviewed. The run's log names them.
- `apps/api/test/worker.e2e-spec.ts` runs a review through the API, queue and worker.

### Pull requests from forks

- **Never approve workflow runs on fork PRs.** A fork PR brings its own copy of the workflows, so an approved run could report any result it likes, including a fake "Fork guard" pass. To accept outside work, read it first, close the fork PR, then push the work to a branch in this repo with a new commit on top and open a PR from there. (Checks belong to a commit, so two PRs with the same commit share them.)
- **Fork guard** (`fork-guard.yml`) fails every PR from outside this repo. It runs `main`'s copy on `pull_request_target`, so the PR can't change it. GitHub blocks that event in public repos unless a policy allows it: Settings → Actions → Policies, an active policy for `.github/workflows/fork-guard.yml` that allows only `pull_request_target`.

### Claude security review check

- It fails on a BLOCK verdict, on any HIGH or CRITICAL finding, and when the PR doesn't target `main`. Read the report, then fix the problem or explain the false positive in a new commit. Don't just re-run it.
- Changing a PR's base branch restarts both Claude reviews (`restart-reviews.yml`). Editing the title or description doesn't, and leaves their results as they are. After pointing a PR at `main`, push a new commit before merging: until then its checks may have used the old base's workflow files.

### Logging rule

Never log request or response objects, headers or cookies: the refresh cookie is sent with every API request. ESLint enforces this in `apps/api/src`, and `apps/api/test/log-hygiene.e2e-spec.ts` sends recognisable values through every kind of request and fails if any of them shows up in logs or responses. Don't add request-logging middleware without a reviewed redaction list.

### Dependency policy

`pnpm-workspace.yaml` refuses package versions published less than 7 days ago (`minimumReleaseAge`), trust downgrades on recent versions (`trustPolicy`), and transitive dependencies from outside the registry (`blockExoticSubdeps`). If `pnpm add` fails with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`, pick an older version rather than weakening the setting. For an urgent security patch that is less than 7 days old, add only that package to `minimumReleaseAgeExclude`, with a comment and a reviewer's approval in the PR.
