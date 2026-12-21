# Deploy notes

Human-run steps for the VPS. Agents don't deploy or touch servers; see `CLAUDE.md`.

## Database users (Phase 1)

The API uses two MySQL accounts, so the audit log is append-only even if the app is compromised.

| Account                          | Env var                | Used by                                                 | Rights                                                                                                                         |
| -------------------------------- | ---------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Migration user (e.g. `migrator`) | `MIGRATE_DATABASE_URL` | the one-off `migrate` service (`prisma migrate deploy`) | all privileges on the app database (owns the schema)                                                                           |
| App user (e.g. `app`)            | `DATABASE_URL`         | `api` at runtime                                        | SELECT, INSERT, UPDATE, DELETE on each table; **SELECT, INSERT only on `AuditLog`**; no DDL, no access to `_prisma_migrations` |

`prisma.config.ts` uses `MIGRATE_DATABASE_URL` for migrations and falls back to `DATABASE_URL` when it isn't set (CI and local test databases, where one root user does both). In production, set both, and give the `api` container only `DATABASE_URL`.

### Setting up the users

1. Create both accounts as a MySQL administrator, each with its own strong password. Don't reuse `MYSQL_ROOT_PASSWORD`.
2. Print the grants and review them:

   ```bash
   pnpm --filter api build
   pnpm --filter api db:grants --database agent_console --app-user app --migrate-user migrator
   ```

   The script only prints SQL; it never connects to a database. The app user's grants start with `REVOKE ALL PRIVILEGES`, because a database-wide grant (such as the one MySQL's `MYSQL_USER` gets automatically) would override the table-level restriction.

3. Run the printed SQL as the administrator.
4. **After every migration that adds a table, re-run the app user's grants.** Until you do, the API gets "command denied" on the new table, so the failure is loud rather than silent.

### Checking it

As the app user, this must fail with "command denied":

```sql
UPDATE AuditLog SET action = action LIMIT 1;
```

Also run `SHOW GRANTS FOR 'app'@'%';` and check that it lists no roles: `REVOKE ALL PRIVILEGES` doesn't remove MySQL 8 roles granted to the account. The generated SQL runs `SET DEFAULT ROLE NONE`, but revoke any leftover role explicitly.

The API e2e suite checks the same thing automatically (`apps/api/test/db-privileges.e2e-spec.ts`).

### TLS

The API allows fetching MySQL's RSA public key over a non-TLS connection only for loopback hosts and single-label hosts such as the Compose service name `mysql` on the private Docker network. For any other database host, add TLS (`?ssl=true` in the URL); otherwise the connection fails.

### Changes needed in deploy files (human-owned)

- `deploy/docker-compose.yml`: give the `migrate` service `MIGRATE_DATABASE_URL` and the `api` service only `DATABASE_URL` (the app user). Tracked in `docs/follow-ups.md` with the separate-env-files item.

## Proxy and client IP

Set `TRUST_PROXY` to the address or CIDR of the reverse proxy in front of the API, as the API sees it. With Docker port publishing that is usually the bridge gateway (for example `172.18.0.1`), not `loopback`. If this is wrong, rate limits and audit-log IPs see either one IP for everyone or a spoofable `X-Forwarded-For`. `true` is refused at startup.

**Proxy read timeout: more than 21 s (30 s recommended).** The slowest normal API answer under database contention is about 21 s: up to 3 tries of a transaction that deadlocks (`retryOnWriteConflict`), each allowed 2 s to get a connection (`maxWait`) and 5 s to run (`timeout`), plus a few milliseconds of jitter. It then answers 503 with `Retry-After` (see "Lock waits are capped at 3 s" under User management). If the reverse proxy's upstream read timeout is shorter (nginx `proxy_read_timeout` defaults to 60 s, which is fine; some load balancers and hosted proxies default lower), the client gets the proxy's 504 with no `Retry-After` instead, and the request may still finish on the API afterwards: the client can't tell whether the change was made. Set the read timeout to at least 30 s, and raise it if `TRANSACTION_OPTIONS` or the retry count in `DEFAULT_WRITE_CONFLICT_RETRY` change (worst case = attempts × (maxWait + timeout)).

**Event streams (`GET /runs/:id/events`)** stay open for up to 15 minutes and then reconnect. They send something at least every 20 seconds or so, so a read timeout of 30 s is enough, but the proxy must not limit how long a whole response takes. It must also pass events on at once: no response buffering (the API sends `X-Accel-Buffering: no`, which nginx obeys) and no compression for `text/event-stream`. Every open stream holds one connection; the API allows 500 per process. Use HTTP/2 towards browsers: with HTTP/1.1 a browser opens only about six connections to one host, for all tabs together. Live updates rely on a single API process: with several, a change made by another one shows up after up to 5 seconds.

## Redis

The API needs `REDIS_URL` to start, for the login rate limits (and later BullMQ). In production the URL must include a password (the API refuses to start without one); use `rediss://` if Redis isn't on the private Docker network. If Redis is unreachable, login answers 503 rather than skipping the rate limit, and `GET /ready` reports `unavailable`. `/ready` reuses its result for one second, and should still be reachable only from inside the network (the reverse proxy doesn't need to expose it).

## First admin account

After the first `migrate` run, create the first admin from a one-off `api` container (or any machine that reaches the database as the app user):

```bash
read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
ADMIN_EMAIL=admin@example.com node dist/cli/create-admin.js
unset ADMIN_PASSWORD
```

It refuses an email that's already used and prints only the new user's id. It creates an admin whenever the email is free, not only the first one, so treat access to the database credentials (which this needs) as admin access. Don't put `ADMIN_PASSWORD` in an env file or compose file.

## User management

**Handing over an initial password.** An admin creates a user with `POST /users` and chooses the initial password. Send it through a channel other than the one that carries the address (a password manager share or a call, not the same email thread), and ask the user to change it at once with `POST /auth/password`. The app forces the change: until the user does it, their session can use only `GET /auth/me`, `POST /auth/password`, `POST /auth/refresh` and `POST /auth/logout` (see "Forced password change" below). The initial password stays valid until it is used, with no expiry (planned: `docs/follow-ups.md`), so hand it over only when the user is ready to sign in, and disable the account if it was never used. The password is never written to the audit log or to logs.

**Forced password change (migration `user_must_change_password`).** Adds `User.mustChangePassword BOOLEAN NOT NULL DEFAULT false`, with `ALGORITHM=INSTANT` (metadata-only on MySQL 8.4, no table rebuild; if MySQL refuses INSTANT the migration fails instead of falling back). Existing rows read `false`, so nobody is locked out, and the old app version ignores the column. Order: run the migration first, then deploy the new app version: new code before the migration fails every authenticated request (the session lookup selects the missing column). It still takes a brief exclusive metadata lock, so run it while traffic is quiet, with nothing long-running holding `User`, and optionally with a short `lock_wait_timeout` (as for the index migration above). Rolling back the app needs no down migration, **but an app version from before this change ignores the flag, so rolling back lifts the restriction for every flagged user until you redeploy**: anyone holding an initial password then gets full access for that account's role. Before rolling back, disable the flagged accounts that haven't been used yet (and re-enable them after redeploying). **Never drop the column** while any user is flagged: an older app version would ignore it, but dropping it makes the restriction disappear for flagged users. There are no new tables, so no grant changes. The CLI-created admin is not forced to change their password (they typed it themselves, and anyone with database credentials is already effectively an admin). A flagged user who forgets their initial password needs an admin to create a new account for them: there is no admin password reset yet (`docs/follow-ups.md`).

**Recovering with no active admin.** The API refuses to remove the last active admin, so this only happens through direct database changes. Create a new admin with the CLI, as in "First admin account" above; it needs only the database credentials. Then re-enable or demote accounts through the API.

**Short lock during admin changes.** Changing a role, disabling an account or re-enabling one locks the active admins (`SELECT ... FOR UPDATE`) for the few milliseconds the transaction takes. With the `User(role, disabledAt)` index (migration `20261214160600_user_role_disabled_at_index`) that lock covers the active admins' rows, their index entries and the gaps at both ends of that range, not the whole table, so logins, password changes and most users' changes don't wait on it. Changes right next to the range can wait briefly: creating a new admin, and some approver changes (approver is the role just below admin in the index, so a change landing in the gap just below the admin entries waits). On a very small table, such as a fresh install, MySQL may still choose a full table scan and lock every row as before; that is harmless (the same few milliseconds, and just as correct), and the index takes over as the table grows. Two admin changes at the same moment can deadlock; MySQL rolls one back and the API retries it (up to 3 tries), so admins see a normal answer. The app database user needs UPDATE on `User`, which it already has; `db-privileges.e2e-spec.ts` checks it.

**Lock waits are capped at 3 s; contention answers 503.** The API sets `innodb_lock_wait_timeout = 3` on every connection of its own pool (through the driver's `sessionVariables`; constant `LOCK_WAIT_TIMEOUT_SECONDS`). The server default (50 s) is left alone, so migrations and other clients are unaffected; don't lower it globally for this. Prisma's transaction limits are pinned to 5 s (`timeout`) and 2 s (`maxWait`), and the lock wait must stay below the transaction timeout (a unit test checks it). A request that waits 3 s for a row lock (MySQL 1205), runs past the transaction timeout or finds no free connection (P2028), or still deadlocks after its retries answers **503** with `Retry-After: 2` and `{ "statusCode": 503, "error": "Service Unavailable", "message": "The database is busy, try again" }`; its transaction was rolled back, so nothing was written. Before this, such a request waited up to 50 s and answered 500. Each 503 logs one warning, `503 <reason> (<Prisma code>) on <method> <route template>`, from the `DatabaseBusy` logger (no SQL, ids, body or cookies); a steady stream of them means something holds locks for seconds (a long manual transaction in a console, a stuck migration), which is worth investigating. A `sessionVariables` option already in `DATABASE_URL` must be a JSON object; it's kept, but the app's lock wait wins.

**Running the index migration.** The migration only adds an index and builds it online (`ALGORITHM=INPLACE, LOCK=NONE`): reads and writes continue while it builds, it can run before or after the new app version, and rolling back the app needs no down migration. It still takes a brief exclusive metadata lock at the start and at the end, so a long-running transaction on `User` would stall it, and every query queued behind it, until `lock_wait_timeout`. Run it while traffic is quiet, and make sure no long transaction or open console session is holding `User`. If you want it to give up quickly instead of queueing, run it with a short `lock_wait_timeout` for that session (for example `SET SESSION lock_wait_timeout = 10`) and retry.

**Password-change limit.** `POST /auth/password` allows 5 attempts per user per 15 minutes, counted in Redis (the same fixed window as login). Someone holding a stolen session can use up the limit and block the real user from changing their password for up to 15 minutes; each lockout is audited once as `user.password_change_failed` with reason `rate_limited`. If Redis is down the endpoint answers 503.

## GitHub webhooks

**Configuration.** `GITHUB_WEBHOOK_SECRET` goes to the `api` service only, never to the worker or the web app. Production refuses to start without one of at least 32 characters; generate it with `openssl rand -hex 32` and paste the same value into the App's settings. Split the shared `.env` in `deploy/docker-compose.yml` first (see `docs/follow-ups.md`), because today every service receives the whole file.

`GITHUB_APP_ID`, `GITHUB_APP_SLUG` and `GITHUB_APP_PRIVATE_KEY_BASE64` also go to `api` only, and production refuses to start without all three. The private key can act on every repository the App is installed on, so the env split matters even more for it. The value is the whole downloaded key file in base64, on one line; delete the file afterwards. To replace a key: generate a second one in the App's settings, deploy it, then delete the old one there (GitHub accepts both meanwhile).

**Outbound access.** Connecting a repository needs HTTPS from the `api` container to `api.github.com`, and a correct server clock: GitHub refuses the App's credentials when it is too far off (502, and `refused (401)` in the log).

**First deploy (migration `github_integration`).** It only creates five new tables, so it can run while the old version serves traffic. `deploy.sh` runs the migration and restarts the API in one go, so the order is:

1. Split the env files and set `GITHUB_WEBHOOK_SECRET`, the three `GITHUB_APP_` variables and **`NODE_ENV=production`** for `api`. `NODE_ENV` defaults to `development`, and nothing in `deploy/` sets it: without it the API starts even with no secret (webhooks answer 503), accepts a 16-character one, and also skips the https-origin and Redis-password checks. With it, a missing or short secret makes the new version refuse to start and the deploy fail.
2. Keep the App's webhook **inactive**, and deploy.
3. **Re-run the app user's grants** (see "Database users"). Until then every webhook for a connected repository answers 500 ("command denied"). The generated SQL starts with `REVOKE ALL PRIVILEGES`, so run all of it as one batch at a quiet moment: requests that land between the revoke and the grants fail too.
4. Activate the webhook.

**Failed deliveries.** GitHub doesn't retry on its own. After an outage or a 5xx, open the App's settings, Advanced, Recent Deliveries, and redeliver the failed ones, oldest first (GitHub keeps them for a few days). A delivery that was already processed answers `duplicate`, and an event older than the stored state isn't applied. One exception: pull request timestamps have one-second precision, so redelivering an event from the same second as a newer one can put a PR back to the older state until its next event. During a rollback to a version without this endpoint, webhooks get 404; redeliver them afterwards.

**Reverse proxy.** Anyone can reach this path, and the API has to read the whole body (up to 1 MB) before it can check the signature. Limit the body size (1 MB) and the request rate for `/webhooks/github` at the proxy, with two rates: a generous one for GitHub's `hooks` ranges (`https://api.github.com/meta`) and a strict one for everyone else. GitHub doesn't retry a 429, so a limit that is too tight loses events: alert on 429s from those ranges and redeliver what was dropped. Being in GitHub's ranges proves nothing by itself, because anyone can point their own repository's webhook here; only the signature does. The proxy must pass the body through unchanged: anything that rewrites or decompresses it breaks the signature.

**Refused signatures** log `Refused <n> webhook(s) with an invalid signature` at most once a minute and aren't audited. A steady stream means a wrong secret on one side, or someone probing.

**Changing the secret.** The API accepts one secret at a time. Set the new value on the API and in the App's settings as close together as possible, while the repositories are quiet. Deliveries in between get 401. Once both sides match, redeliver the refused ones, oldest first: GitHub signs a redelivery with the App's current secret (confirmed in the smoke test on 2026-12-16, check 9). A final event (a merged pull request, a completed run) may have no next event, so don't skip this. Zero-downtime rotation is a follow-up.

## Idempotency keys (migration `idempotency_key`)

Adds one table, `IdempotencyKey`, and changes nothing else, so the order is: run the migration, **re-run the app user's grants** (see "Database users"), then deploy. `POST /repositories/:id/security-reviews` uses it. Rolling back the app needs no down migration.

A request that repeats a key waits up to 3 s for the first one and holds a database connection meanwhile, then answers 409 with `Retry-After: 2`. Rows hold the answer that was sent, never the request: only its hash.

## Agent jobs (migration `runs_and_jobs`)

Adds the tables `Run`, `Job`, `JobEvent` and `Finding`, and a nullable `runId` on `PullRequest`. In this order:

1. **Block `/internal/` at the reverse proxy**, before anything else. Those routes are for the worker, which reaches the API over a private network. Match the path without regard to case, because the API does too (nginx: `location ~* ^/internal(/|$) { return 404; }`), and check that `/INTERNAL/` is blocked as well. The bearer token is the second barrier, not the only one.
2. Run the migration. Adding the foreign key copies `PullRequest` and blocks writes to it meanwhile. A webhook that waits too long fails, so redeliver failed deliveries from the GitHub App's settings afterwards.
3. **Re-run the app user's grants** (see "Database users").
4. Deploy the API.

Rolling back the app needs no down migration: older code ignores the new tables and column.

The later migrations `user_disabled_reason` and `user_role_lost_reason` each only add a value to `Job.failureReason`. They need no new grants. Run them before the new API. Before rolling back the API, a human must replace the values that the older version doesn't know, because it answers an error for every page of `GET /runs` that contains one:

```sql
UPDATE `Job` SET `failureReason` = 'repository_disabled' WHERE `failureReason` IN ('user_disabled', 'user_role_lost');
```

Run it again once the old version is up and the new one has stopped: until then, the new one can still write these values. The audit log keeps the real reason. The enum values themselves can stay.

**Explanations (migration `explain_finding`).** Adds the table `FindingExplanation`, the column `Run.findingId` and the value `explain_finding` to `Run.type` and `Job.type`. Order: run the migration, **re-run the app user's grants** (see "Database users"), **deploy the worker, then the API**. The new worker works with the old API, and it fails an explanation at once, at no cost, until it can run one. An older worker can't read such a job: it would hang until its lease ran out, and count its whole $1 cap towards the daily budgets. Rolling back the API: an older version answers an error for every page of `GET /runs` that contains an explanation run, so a human must relabel those rows first. End the unfinished ones before relabelling them, or the old worker would run them as reviews. Stop the API before this, so that no new ones appear. Relabelled rows are not real reviews; only the audit log tells them apart. The new column and table can stay.

```sql
UPDATE `Job` SET `status` = 'failed', `failureReason` = 'not_started', `finishedAt` = NOW(3)
  WHERE `type` = 'explain_finding' AND `status` IN ('queued', 'running');
UPDATE `Run` SET `status` = 'failed', `finishedAt` = NOW(3)
  WHERE `type` = 'explain_finding' AND `status` IN ('queued', 'running');
UPDATE `Run` SET `type` = 'security_review', `findingId` = NULL WHERE `type` = 'explain_finding';
UPDATE `Job` SET `type` = 'security_review' WHERE `type` = 'explain_finding';
```

**Running explanations (4b-2).** Rebuild the sandbox image (it has a new task file, `explain-finding.md`), then deploy the broker **with the new image's digest in `SANDBOX_IMAGE`** (the broker only takes a pinned digest, and the old image refuses the new job type), then the worker. The broker and the image accept `explain_finding` before the worker sends one; a new worker with an old broker has its explanation jobs refused by the broker (a 400), which fails them as `sandbox_error`. Rolling back the worker to the version before this step makes it refuse explanation jobs again, at no cost. Nothing else changes: the tools are the same read-only list, and the finding reaches the sandbox only as JSON in its stdin, never as a broker or Docker argument; inside the sandbox it is part of the prompt argument to `claude`, after the fixed task text.

**Fix flow, part 1 (migration `fix_flow`, 5a-1).** Adds the values `plan_fix` and `implement_fix` to `Run.type` and `Job.type`, the failure reason `publish_failed`, and the tables `FixPlan`, `Approval` and `FixChange`. Nothing creates these yet: the order is only that the migration runs first, then **re-run the app user's grants** (see "Database users") for the three new tables. An older worker or API never sees a new job type, because nothing queues one until 5a-2. Rolling back: the new tables and values can stay.

**Fix flow, part 2 (5a-2).** The API gets `POST /findings/:id/fix` and `GET /runs/:id/fix`. No migration, and the web app doesn't call them yet. Until the worker, broker and sandbox can run a `plan_fix` job (5b), a plan that someone requests through the API fails at once at no cost (the worker refuses the job type), and the finding goes back to `open`. **Release order:** deploy 5a-3 (reject, and the sweep that expires a plan and reopens its finding) before, or together with, the worker that can finish a `plan_fix` job (5b-2). Until a plan can be rejected or expire, a plan that succeeded would leave its finding in `fixing`, where it can be neither planned again nor ignored. Rolling back the API: fail the queued and running `plan_fix` jobs and runs, put `fixing` findings back to `open`, and relabel the `plan_fix` rows as `security_review` as in the explain notes (or leave them if the old API can read the new enum value, which it can't: relabel first).

**Fix flow, part 3 (5a-3).** `POST /runs/:id/fix/approve` and `/fix/reject` (approvers and admins; `:id` is the plan run), the 7-day expiry in the sweeper, and the API setting `APPROVAL_SEPARATION_OF_DUTIES` (default `true`). No migration. An approval queues an `implement_fix` run; until 5b the worker refuses that job type, so it fails at once and the finding goes back to `open`. With the sweeper running, 5a-3 meets the release-order requirement above.

**Fix flow, part 4 (5a-4).** The API's GitHub client can publish an approved change (blobs, tree, commit, a new `agent-console/fix-*` branch, a draft PR) with a one-repository write token, and its fetch refuses every other GitHub write (merge, ref update or delete, auto-merge, comments, reviews). Nothing calls it yet (5a-5), and no GitHub App permission changes: the App already has `contents: write` and `pull_requests: write`. No migration and no setting. Rolling back needs nothing.

**Fix flow, part 5 (5a-5a).** The API takes a change set from an `implement_fix` job on `POST /internal/jobs/:id/change-set` (JSON up to 2 MB on this one route; other routes keep 100 KB, and the reverse proxy must allow 2 MB there and keep blocking `/internal/`). It is kept in `FixChange` until it is published (5a-5b). No migration and no setting. Until 5a-5b, an implement run that succeeds leaves its finding in `fixing`: deploy 5a-5b before the worker step 5b-2.

**Fix flow, part 6 (5a-5b).** After an `implement_fix` job succeeds, the API publishes its change set: a branch `agent-console/fix-<run id>` and a draft pull request, with a one-repository write token (`contents` and `pull_requests` write; no App permission change). It checks the approval in the database again first. Title, commit message and body hold only ids and fixed words. The `pull_request` webhook links the PR to its run (only a PR from our branch, in this repository, with the number we opened); a merge sets the finding to `fixed`, a close without merge gives it back. A failed publish ends the run as `publish_failed` and frees the finding. The sweeper publishes a change that nobody started after 2 minutes and fails one that never ended after 15. No migration and no setting; it uses one API process per repository at a time, so run a single API process (or add a queue) before scaling out. Each connected repository needs the prerequisites in `docs/plans/phase-5.md` (branch protection, secrets behind environments, draft PRs on its plan). Rolling back leaves open draft PRs and `agent-console/*` branches: close and delete them by hand. This meets the release-order requirement: deploy it before the worker step 5b-2.

**Fix flow, part 7 (5b-1a).** The sandbox image knows the `plan_fix` job: a new task file `plan-fix.md` in `/opt/kit` (one line added to the image's `COPY`), and the broker accepts `type=plan_fix`. This changes the image, so build and publish it again, then give the broker the new `SANDBOX_IMAGE` digest. Nothing sends such a job until the worker step 5b-2. `implement_fix` comes in 5b-1b.

**Fix flow, part 8 (5b-1b).** The sandbox image also knows `implement_fix`: the task file `implement-fix.md` (one more name in the image's `COPY`), the approved plan as input, and an edit applier that turns the agent's answer into a change set after the agent has ended. The broker accepts `type=implement_fix`. Build and publish the image again, and give the broker its new `SANDBOX_IMAGE` digest (together with 5b-1a's, one image). Nothing sends such a job until the worker step 5b-2.

**Fix flow, part 9 (5b-2).** The worker now runs `plan_fix` and `implement_fix` jobs (until now it failed them at once, at no cost). Deploy the API (5a), the sandbox image and broker (5b-1) first, and the worker last, or a job would reach a worker that can't run it. An `implement_fix` job sends its change set to the API (`POST /internal/jobs/:id/change-set`, up to 2 MB) before it is reported as done; the reverse proxy must allow that size on that route only. No new setting.

**Fix flow, part 10 (5c-1).** The API gains one read-only route, `GET /findings/:id/fix` (any signed-in user), and the web app gains the Fix it panel: a plan, and Approve and Reject for approvers. Deploy the API before the web app. No setting, no migration. Fix it stays harmless without a worker that can run the jobs: the plan stays queued until one does (or fails, if the worker is the old one: deploy the worker, part 9, first).

**Fix flow, part 11 (5c-2).** `GET /runs/:id/fix` and `GET /findings/:id/fix` gain a `change` field: the files the fix made (flagged when the approved plan didn't list them), and its pull request with its state and CI status. The run page of a plan or fix run gets a Fix section, and the finding's panel shows the pull request card. Deploy the API before the web app; no setting, no migration. The pull request link is only ever built from the repository's owner and name on github.com.

**Configuration.** Leave `WORKER_API_TOKEN` empty until the sandbox is approved (PR 3e): empty turns agent jobs off. Later, generate it with `openssl rand -hex 32` and give it only to `api` and `worker`. The API accepts one value at a time, so a change interrupts running jobs: wait until none is running.

The worker also needs `WORKER_API_URL`, the API's origin on the private network (`http://api:4000` in Compose), `REDIS_URL` with its own restricted Redis user, and `NODE_ENV=production`. Give it nothing else: with jobs on, it refuses to start if its environment has a database, GitHub App, webhook or Anthropic secret. Today every service shares one environment file, so split it first (see `docs/follow-ups.md`).

Job limits (turns, cost, time, concurrency) are set in code (apps/api/src/jobs/job-policy.ts and the worker), not in env. Each worker process runs one job at a time.

**Model gateway** (`apps/gateway`, on the sandbox VM). It holds the Anthropic API key and refuses to start with a subscription token, or with a secret of another component. It needs `NODE_ENV=production`, `ANTHROPIC_API_KEY`, `GATEWAY_CONTROL_TOKEN` (`openssl rand -hex 32`, shared with the broker only) and `GATEWAY_CONTROL_SOCKET`, a path in a directory that only the gateway and the broker mount. The socket is open to the gateway's user and group. `GATEWAY_PORT` (4200) is for the sandboxes: never publish it on the host. The only outside host it needs is `api.anthropic.com`. Turn on log rotation for it (`max-size`, `max-file`). A restart ends every running job's credential, so restart it when no job runs. The models, prices and limits are in code (`apps/gateway/src/policy.ts`). Give its container a memory limit of 512 MB: the image caps its heap at 384 MB to match (`apps/gateway/Dockerfile`). The control socket's directory must be writable by the image's `node` user, and the broker needs the same group.

**Broker** (`apps/broker`, on the sandbox VM). The only component with the Docker socket: mount `/var/run/docker.sock` and give the socket's group with `group_add`, never `privileged`. It needs `NODE_ENV=production`, `BROKER_TOKEN` (`openssl rand -hex 32`, shared with the worker only), `BROKER_TLS_CERT` and `BROKER_TLS_KEY` (a certificate from our private CA, TLS 1.3 only), `GATEWAY_CONTROL_TOKEN`, `GATEWAY_CONTROL_SOCKET`, `GATEWAY_CONTAINER` (the gateway's container name, which it joins to each job's network) and `SANDBOX_IMAGE`, pinned by digest. In production it refuses any runtime but `runsc`, an image without a digest, a missing certificate, and the secrets of other components. `BROKER_PORT` (4300) is published only to the VPS's address, through the VM's firewall. Limits, mounts and arguments are in code (`apps/broker/src/policy.ts`). One job at a time; on start and every 5 minutes it removes job containers and networks left by a crash. Restarting it ends the running job.

**Sandbox image** (`apps/sandbox`). Never run by hand on the VM: the broker starts one per job. It holds the pinned CLI (`apps/sandbox/kit/cli`) and our agent kit, and no credential. `runsc` must be installed and registered with Docker on the VM, and Docker Engine must be 28 or later: older engines ignore the isolated gateway mode of the job networks, and before 26 an internal network still forwarded DNS queries (CVE-2024-29018). The broker refuses to start on an older engine.

**Retention.** The API deletes a job's events (its live log) and raw answer 30 days after the job ended, in small batches every 30 seconds. Findings, runs and the audit log stay. The period is set in code (`apps/api/src/jobs/job-policy.ts`). Backups keep the deleted rows until they expire themselves.

**Network.** The worker needs the API, Redis, `api.github.com` and `codeload.github.com`, and nothing else.

**Stopping the worker** ends its current job, which is reported as failed. Set `stop_grace_period: 60s` for the worker before jobs are turned on. With Docker's default of 10 seconds, a worker that is waiting for a source token can be killed before it revokes it, and the token then stays valid for up to an hour. If the worker is killed, the API fails the job when its lease runs out, after at most 2 minutes.

**Redis.** BullMQ needs `maxmemory-policy noeviction`. Losing Redis loses no jobs, because the `Job` table is the source of truth.

## Login rate limits and account lockout

Login allows 5 attempts per account (counted on the stored, normalised email) and 20 per client IP in a fixed 15-minute window. Every attempt counts, successful or not, and a successful login then resets the account's counter.

**Known trade-off:** anyone who knows an account's email can lock it out of password login for up to 15 minutes by making 5 failed attempts, and can repeat this every window. The window is fixed (extra attempts don't extend it), the account and its existing sessions are unaffected, and each lockout is recorded once as `auth.login_rate_limited`. If this is abused, look for the source IPs in the audit log and block them at the reverse proxy. A per-account CAPTCHA or lockout bypass for known devices would be a later change.

The per-IP limit depends on `TRUST_PROXY` being right (see "Proxy and client IP" above): behind a misconfigured proxy, every user shares one IP bucket. IPv6 clients are counted per /64 network, and IPv4-mapped IPv6 addresses as their IPv4 address.

Redis keys for the per-account counters hold an unsalted SHA-256 of the email. That keeps addresses out of a casual look at Redis, but it isn't secret: anyone who can read Redis can test guessed addresses. Keep Redis on the private network with a password.

## Web and API domains

The web app and API must share a parent domain (for example `console.example.com` and `api.example.com`), because the session cookies are `SameSite=Strict`. Set `WEB_ORIGIN=https://console.example.com` on the API; the API refuses non-https origins in production.
