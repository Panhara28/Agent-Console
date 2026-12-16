# Phase 3 plan: agent worker and security review

Status: **approved** (2026-12-16), with decisions 1–6 as recommended and one change made at approval: the worker never runs git on an untrusted repository; it downloads the commit's tarball and passes it into the sandbox unopened. **Before PR 3e starts, the final sandbox section goes back to a human for review.**

The spike ran on 2026-12-16 (results below). **Item 1 is open: the subscription terms don't clearly allow the gateway design, so PR 3a is on hold until a human decides.**

## Goal

An operator starts a security review of a connected repository with one API call. A worker runs `claude -p` in a throwaway sandbox, and the validated findings are stored and streamed live to signed-in users.

## Sandbox design

```
API ──BullMQ──► worker ──fixed API──► broker ──► one gVisor container per job
 ▲                 │                              (claude -p, no real secrets)
 └─ events, token ─┘                                       │ only route out
                                              model gateway ──► api.anthropic.com
```

### One container per job

- Runs under gVisor (`runsc`) as a non-root user, with a read-only root filesystem and a temporary work directory. Production refuses any other runtime.
- All capabilities dropped, `no-new-privileges`, and limits on CPU, memory, process count and time.
- Always destroyed after the job, whatever the outcome. A cleanup task removes orphans after a crash.
- One network per job, so jobs can't reach each other. `--internal` alone isn't enough: the spike reached a service on the host through the bridge's gateway address. Create each network with `com.docker.network.bridge.gateway_mode_ipv4=isolated` as well, which gives the bridge no host address, and test it in 3e.
- The gateway is given to the container as a fixed host entry (`--add-host`), because Docker's built-in DNS doesn't work under gVisor.
- The worker never gets the Docker socket. Only the **broker**, a small separate process, can start containers. Image, mounts, network, limits and CLI arguments are fixed in its code; the worker can only create a job, read its stream and kill it.

### No production secrets

| Component | Holds                                                                                    |
| --------- | ---------------------------------------------------------------------------------------- |
| API       | Database access, GitHub App private key, webhook secret                                  |
| Worker    | Restricted Redis login, API and broker credentials, the job's GitHub token (briefly)     |
| Broker    | Container engine access, its own credential                                              |
| Gateway   | Claude OAuth token                                                                       |
| Sandbox   | Only a per-job gateway credential that expires with the job; useless outside its network |

The OAuth token is not given to the `claude` process (BUILD_PROMPT 5.3 was amended to match). The target repository's hooks run under `claude -p`, so they are untrusted code next to that process, and a malicious repository could steal a token kept there.

The worker's Redis user is limited to the BullMQ keys, because Redis also holds the login rate limits.

### Network allowlist

- The sandbox reaches only the model gateway: no GitHub, no package registries, no general DNS.
- The gateway forwards only `POST /v1/messages` and its token-counting endpoint to `api.anthropic.com`, and replaces the per-job credential with the OAuth token.
- The gateway rejects request bodies that use server-side web tools, remote MCP servers or URL-sourced content: each is a way out to the internet through Anthropic's servers.
- The gateway enforces request, token and spend caps per job. A repository hook can call it directly and bypass the CLI's own limits, and the spike showed that `--max-turns` doesn't count a subagent's turns.
- The worker reaches only `api.github.com`, `codeload.github.com`, the API, Redis and the broker. GitHub's tarball endpoint answers with a redirect to `codeload.github.com` (checked 2026-12-16), so that host is needed; the sandbox reaches neither.

### Per-job GitHub token

- Minted by the API for one repository id with `contents: read`, after checking the installation's permissions again. Issued once per job lease.
- The worker asks for it at job start over the internal API. It never goes into Redis, logs, command arguments, URLs or the sandbox.
- Used only to download the source, then revoked in a `finally`.

### Getting the source into the sandbox

_(Changed at approval.)_ Nothing outside the sandbox parses repository content: no git, no unpacking.

1. **Download (worker).** `GET /repos/{owner}/{repo}/tarball/{sha}` with the full 40-character commit SHA, never a branch name. Exactly one redirect is followed, only to `https://codeload.github.com`, and without the `Authorization` header. For a private repository that URL carries a temporary credential, so it is treated as a secret and never logged. Time limit and compressed-size limit, counted while streaming.
2. **Hand over (worker to broker to container).** The bytes are streamed to the container's stdin unopened: not decompressed, listed or inspected.
3. **Unpack (inside the sandbox, before `claude` starts).** A small extractor in the image, as the non-root user, into an empty work directory. It refuses:
   - absolute paths and any `..` path segment
   - symbolic and hard links whose target is outside the work directory, and any entry that would be written through a link
   - every entry type other than file, directory and link (devices, FIFOs, sockets)
   - anything over the limits, counted on real unpacked bytes, not on the sizes the headers claim

   Any refusal fails the job with a clear reason. Entries are never skipped, because a skipped file would be missing from the review without anyone noticing. Set-user-id bits and ownership are dropped.

| Starting limit  | Value  |
| --------------- | ------ |
| Compressed size | 100 MB |
| Unpacked size   | 500 MB |
| One file        | 50 MB  |
| Files and links | 50,000 |
| Path length     | 1,024  |

The work directory's own size limit is the backstop. There is no `.git` directory in the sandbox, so repository hooks that call git will fail there.

### How `claude -p` runs

`ClaudeCliRunner` implements `AgentRunner`. No shell; arguments are an array built by the broker from the job type and limits, so a compromised worker can't choose flags:

```
claude -p <prompt> --output-format stream-json --verbose
  --max-turns <n> --max-budget-usd <n>
  --tools <read-only list> --allowedTools <same list>
  --permission-mode dontAsk --setting-sources project
  --strict-mcp-config --no-session-persistence
```

- Environment: `ANTHROPIC_BASE_URL` (the gateway), the per-job credential and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- Tools for `security_review`: Read, Grep, Glob and the subagent tool. No Bash, Edit, Write or web tools.
- Never `--dangerously-skip-permissions` or `bypassPermissions`; a test fails if either ever appears. Repository settings that ask for bypass mode had no effect in the spike, with or without an explicit `--permission-mode`; the image also disables it in managed settings as a second barrier.
- The target repository's permissions and hooks load (`--setting-sources project`); nothing comes from a user's settings. The docs say `claude -p` runs project hooks, but ignores project **allow** rules in a folder nobody has trusted.
- Every stream line is untrusted and validated with zod. The final result must contain one JSON block matching the findings schema; otherwise the job fails and keeps the raw text.
- **Limitation:** `.claude/agents/security-reviewer.md` expects Bash for `git diff` and the scanners. This version reviews a whole commit by reading files only.

## Spike results (2026-12-16)

Throwaway code and containers, all removed. Claude Code 2.1.348, gVisor `release-20261207.4` inside a nested Docker 29, a fake Anthropic API and a dummy token. The fixture repository was hostile: its settings asked for `bypassPermissions`, allowed all Bash and added a hook. Nothing was sent to Anthropic.

| #   | Question                                 | Result                                                                                                                                                                                                           |
| --- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a  | Does the CLI work through the gateway?   | **Partly tested.** With a placeholder in `CLAUDE_CODE_OAUTH_TOKEN`, the CLI sends it as `Authorization: Bearer`, with the OAuth `anthropic-beta` value, so the gateway can swap it. Not tried with a real token. |
| 1b  | Do the subscription terms allow it?      | **Open.** See below.                                                                                                                                                                                             |
| 2   | Does `--tools` limit subagents?          | **Yes.** `security-reviewer` asks for Bash, wasn't offered it, and a forced call was refused.                                                                                                                    |
| 3   | Are all flags accepted?                  | **Yes.** `--max-turns` and `--max-budget-usd` both stop a run, but `--max-turns` ignores subagent turns, and the budget is checked only after a call (a $0.001 cap ended at $0.0025).                            |
| 4   | Does gVisor work with the job's network? | **Yes, with two changes** (above): an isolated gateway mode and a fixed host entry. The internet, GitHub, other jobs and the host were then unreachable; memory and process limits held.                         |
| 5   | Can the repository turn on bypass mode?  | **No.** Its allow rules were ignored too. Its hook did run.                                                                                                                                                      |

**Item 1b.** Anthropic's [legal page](https://code.claude.com/docs/en/legal-and-compliance) says developers "may not collect, store, or intermediate Claude.ai credentials or session tokens", and that third-party developers may not route requests through plan credentials on behalf of their users. The [authentication page](https://code.claude.com/docs/en/authentication) does offer `claude setup-token` for "CI pipelines and scripts". Neither says whether an internal team tool is covered, whether one token may serve several people's jobs, or whether a gateway may hold it. An API key held by the gateway avoids the question and keeps the same design.

## Acceptance criteria

1. One API call on a connected repository starts a review, and its validated findings end up in the database. Viewers get 403. (The button is Phase 4.)
2. An end-to-end test covers API, queue and worker with a fixture repository and a runner that replays recorded stream-json output.
3. Idempotency behaves as described below.
4. The turn, cost and time limits each end the job and destroy the container.
5. Invalid agent output gives a failed job with the raw text: no findings, no repair.
6. SSE needs a session and access to the run, resumes from `Last-Event-ID`, and closes soon after the session is revoked.
7. A hostile tarball (absolute path, `..`, a link pointing outside, over a limit) fails the job and writes nothing outside the work directory.
8. Tests show the sandbox holds no GitHub, Claude, database or Redis secret, and reaches only the gateway.
9. A crashed worker or a lost enqueue never runs a job twice or leaves it running forever.

## Decisions (approved 2026-12-16)

| #   | Decision                             | Choice                                                                                                                                                        |
| --- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Sandbox host                         | A separate small VM for the broker and gateway. Sharing the VPS is cheaper, but a sandbox escape or broker compromise could then reach MySQL and the App key. |
| 2   | OAuth token held by the gateway only | Yes. Amend BUILD_PROMPT (agent runner section and 5.3) and CLAUDE.md to match.                                                                                |
| 3   | Split                                | Five PRs, 3a to 3e.                                                                                                                                           |
| 4   | Schema                               | Five new tables and one nullable column, additive only (below).                                                                                               |
| 5   | Dependencies                         | `bullmq` (api and worker) and `zod` (worker). Both are in the spec; exact versions are confirmed when they are added.                                         |
| 6   | `POST /users` and `Idempotency-Key`  | Leave it out for now: hashing its body would store a fast, crackable hash of the password.                                                                    |

## Idempotency-Key

- Required on `POST /repositories/:id/security-reviews`. One UUID per user action, reused on every retry. Unique per user, method and route template; expires after 24 hours.
- The request hash covers the validated body **and the route parameters**; otherwise one key could replay across two repositories.
- Same key and request: replay the stored status and body, with no second run or audit row. Different request: 422. Still in flight: 409 with `Retry-After`.
- Order inside the transaction: actor check, key insert, change, audit row, stored response. A rollback leaves no key, so a retry runs normally.
- A concurrent request waits on the unique index. If the first commits, the second replays. If it rolls back, the second runs. After the 3 s lock wait (MySQL 1205) it gets the 409: that error is caught at the key insert only, because `DatabaseBusyFilter` would answer 503. Every other lock timeout stays 503.
- The key's unique violation becomes its own error at the insert, so it can't be confused with another P2002.
- `retryOnWriteConflict` wraps the whole transaction, as elsewhere.
- CORS must allow `Idempotency-Key` and expose `Retry-After`; today it does neither.
- The route scan doesn't check `@Headers` arguments; extend it.

## Runs, queue and internal API

- **Enqueue:** the `Job` row is the outbox. Commit it as `queued` with `enqueuedAt` null, add it to BullMQ with the job's id, then set `enqueuedAt`. A sweeper re-adds missed rows.
- **No double runs:** starting a job is a compare-and-swap from `queued` to `running` that issues a lease. BullMQ gets one attempt and no stalled re-runs. An expired lease fails the job; a retry is a new user action.
- **Internal routes** (`start`, `source-token`, `events`): a new `worker` access rule, not `@Public()`, with a bearer secret compared in constant time plus the job's current lease. `@SkipCsrf()` is allowed only with that rule or `WebhookSignatureGuard`, and the route scan enforces it. Block `/internal/*` at the reverse proxy.
- **Events** carry a sequence number and are stored once. Batches must fit the 100 KB JSON limit.
- **Audit:** job requested, started, source token issued and finished. Not every log batch.
- **SSE** reads stored events from the database; in-process notifications only trigger the next read. Single API host, as today.

## Schema

Ids are uuid v7 `Char(36)` unless noted, dates `DateTime(3)`.

- **Run:** `repositoryId`, `startedById`, `type`, `status`, `stage`, `commitSha?`, `costUsd Decimal(10,4)`, `startedAt?`, `finishedAt?`. Index `(repositoryId, createdAt)`.
- **Job:** `runId`, `type`, `status`, `attempt`, `leaseId?`, `leaseExpiresAt?`, `enqueuedAt?`, `lastSeq`, limits, token usage, `costUsd`, `failureReason?`, `rawResult? MediumText`. Indexes `(status, enqueuedAt)`, `(status, leaseExpiresAt)`, `(runId)`.
- **JobEvent:** `id BigInt` autoincrement (the SSE event id), `runId`, `jobId`, `seq`, `type`, `payload Json`. Unique `(jobId, seq)`; index `(runId, id)`.
- **Finding:** `repositoryId`, `runId`, `jobId`, `severity`, `category`, `file`, `line?`, `title`, `exploitScenario`, `fix`, `status`, `fingerprint Char(64)` computed by the API. Unique `(runId, fingerprint)`; index `(repositoryId, fingerprint)`.
- **IdempotencyKey:** `userId`, `method`, `route`, `key`, `requestHash`, `responseStatus`, `responseBody Json`, `expiresAt`. Unique `(userId, method, route, key)`; index `expiresAt`.
- **PullRequest:** nullable `runId`. Nothing sets it until Phase 5 creates branches.

## Steps

One commit each, with its tests.

### PR 3a: idempotency

1. `IdempotencyKey` migration, grants and privilege tests.
2. Idempotency service and the shared header schema. Tests: replay, 422, rollback, concurrent requests.
3. CORS headers and the route-scan check for `@Headers`.

The first endpoint that uses it arrives in 3b; until then a test-only controller covers it.

### PR 3b: runs, queue and internal API

1. Shared contracts for jobs, findings and events; audit actions.
2. `Run`, `Job`, `JobEvent`, `Finding` and `PullRequest.runId` migration; grants.
3. `POST /repositories/:id/security-reviews` (operator, approver, admin; key required); run and findings reads.
4. BullMQ producer and sweeper. Tests: crash between commit and enqueue, duplicate delivery.
5. `worker` access rule and route-scan rules.
6. Internal routes. Tests: stale lease, replayed sequence number, disabled repository.
7. One-repository `contents: read` token in `github-app.client.ts`.

### PR 3c: worker

1. Environment config, API client, queue consumer.
2. Tarball download (redirect rule, limits) and token revocation.
3. `AgentRunner`, stream parser and result parser; the replay runner lives under `test/` only.
4. Limits and failure paths; the end-to-end test.

### PR 3d: live events

1. `GET /runs/:id/events` with `Last-Event-ID`.
2. Periodic session re-check, connection cap, heartbeat.

### PR 3e: sandbox and real runner

**Gate:** show the final sandbox section to a human and wait for their review before starting.

1. Model gateway.
2. Broker. It spawns the `docker` CLI with an argument array, so no extra package.
3. Tarball extractor, with hostile-archive tests. Sandbox and worker Dockerfiles (pinned CLI version; bash and jq for the repository's hooks).
4. `ClaudeCliRunner` and the argument builder.
5. Isolation tests, orphan cleanup, docs and a human-run smoke test.

Real jobs stay off until 3e is merged and the infrastructure is approved.

## Human-owned changes before real jobs run

- `deploy/docker-compose.yml`: split the shared `.env` (rated HIGH in `docs/follow-ups.md`), set `NODE_ENV=production`, add the new services and networks, restrict the Redis user.
- The sandbox host with `runsc` installed, and the new images in `deploy.yml`.
- Re-run the app user's grants after each migration.
- `.env.example`: the new worker, broker and gateway variables, and `TOKEN_ENCRYPTION_KEY` (below).

### `TOKEN_ENCRYPTION_KEY`

The placeholder `change-me-32-byte-base64-key` doesn't stop the API starting: no code reads the variable, and the config schema ignores unknown ones (checked by running `loadEnv` with and without it). Phase 3 stores no tokens, so it doesn't need the key. The placeholder would fail once something validates it, because it decodes to 21 bytes and AES-256 needs 32. Use an empty value, with the comment on its own line:

```
# api only. Unused until the app stores a token. 32 random bytes in base64: openssl rand -base64 32
TOKEN_ENCRYPTION_KEY=
```

## Risks

- A malicious repository can still hide or fake its own findings.
- The broker has root-equivalent power on its host, which is why it runs on a separate VM (decision 1).
- **GitHub's tarball can leave files out.** It honours `.gitattributes`: `export-ignore` drops files and `export-subst` rewrites some. A repository can hide a file from the review this way. Accepted in exchange for never running git on untrusted content. Proposed check, **not approved yet**, to decide before 3c: the worker reads the commit's file list from GitHub's Git Trees API and the job reports any file that is missing from the tarball or differs.
- The tarball is hostile input. It is opened only inside the sandbox, so a bug in the extractor or the decompressor is contained there, next to no real secret.
- The worker still handles the raw bytes and follows one redirect. The fixed host list, the size limit and dropping the `Authorization` header cover that.
- The worker, broker and gateway add credentials to create, store and rotate.
- A blocked duplicate request holds a database connection for up to 3 s.

## Out of scope

The web UI; the explain, plan, fix and check jobs; reviews of a diff; GitHub write tokens; daily budgets; per-repository visibility; more than one API host; `AgentSdkRunner`.
