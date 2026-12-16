# Phase 3 plan: agent worker and security review

Status: **approved** (2026-12-16), with decisions 1–6 as recommended, and these changes made by the approver the same day: the worker passes the source in as an unopened tarball and never runs git on it; the gateway holds an Anthropic API key, not a subscription token; nothing from the reviewed repository's Claude Code configuration is loaded; the unpacked files are checked against GitHub's file list. The sandbox section was reviewed and approved again when PR 3a merged, with three additions: file contents are checked too, the gateway limits models and `max_tokens`, and finding text is shown as plain text. **Before PR 3e starts, the final sandbox section goes back to a human for review.**

The spike ran on 2026-12-16 (results below).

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
| Gateway   | Anthropic API key                                                                        |
| Sandbox   | Only a per-job gateway credential that expires with the job; useless outside its network |

The API key never reaches the worker, the broker or the sandbox. `CLAUDE_CODE_OAUTH_TOKEN` stays as it is in this repository's CI and is not used by the app.

The worker's Redis user is limited to the BullMQ keys, because Redis also holds the login rate limits.

### Network allowlist

- The sandbox reaches only the model gateway: no GitHub, no package registries, no general DNS.
- The gateway forwards only `POST /v1/messages` and its token-counting endpoint to `api.anthropic.com`, and replaces the per-job credential (sent as `x-api-key`) with the API key.
- The gateway rejects request bodies that use server-side web tools, remote MCP servers or URL-sourced content: each is a way out to the internet through Anthropic's servers.
- The gateway allows only an explicit list of models, from its own configuration, and refuses any other. It also refuses a request without `max_tokens` or with more than its cap. Both are checked on the parsed body, before anything is forwarded; the list and the cap are never taken from the sandbox.
- The gateway enforces request, token and spend caps per job. The CLI's own limits aren't enough: anything that runs in the sandbox could call the gateway directly, and the spike showed that `--max-turns` doesn't count a subagent's turns.
- The worker reaches only `api.github.com`, `codeload.github.com`, the API, Redis and the broker. GitHub's tarball endpoint answers with a redirect to `codeload.github.com` (checked 2026-12-16), so that host is needed; the sandbox reaches neither.

### Per-job GitHub token

- Minted by the API for one repository id with `contents: read`, after checking the installation's permissions again. Issued once per job lease.
- The worker asks for it at job start over the internal API. It never goes into Redis, logs, command arguments, URLs or the sandbox.
- Used only to read the commit's file list and download the source, then revoked in a `finally`.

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

The work directory's own size limit is the backstop. There is no `.git` directory in the sandbox.

4. **Check the files against GitHub's list (inside the sandbox, before `claude` starts).** _(Approved 2026-12-16.)_ `.gitattributes` can make GitHub leave files out of the tarball (`export-ignore`) or rewrite text in them (`export-subst`), which would hide code from the review or change it.
   - The worker reads the commit's full file list from GitHub's Git Trees API (`recursive=1`, same commit SHA, validated with zod) and passes it in with the tarball.
   - Every file and link on that list must exist after unpacking, compared by exact path. **If any is missing, the job fails** and names the first few paths.
   - The list also has each file's git blob hash. The same hash is computed for every unpacked file (for a link, over its target). **If any differs, the job fails** in the same way.
   - Git also changes honest files when it builds an archive: `eol=crlf` rewrites line endings and `ident` fills in `$Id$` (checked 2026-12-16). When a hash differs, exactly those two changes are undone and the file is hashed again. It passes only if that gives GitHub's hash, so nothing can hide behind them.
   - A Git LFS pointer file matches its hash, but the real content is elsewhere. Pointers are reported as not reviewed.
   - If GitHub marks the list as truncated, the job fails too: the check can't be done.
   - Submodules are on the list as commits, not files. They aren't in a tarball, so they are reported as not reviewed too, instead of failing the job.

### Only our configuration

_(Added 2026-12-16: in the spike, the reviewed repository's hook ran.)_ The reviewed repository is data. Its Claude Code settings, hooks, `CLAUDE.md`, skills, agents and MCP servers are never loaded; the agent may still read those files as content to review.

- `claude` starts in an empty directory outside the repository, which is added with `--add-dir`.
- `--restricted` and an empty `--setting-sources` ignore user, project and local settings, and with them the repository's hooks. `--strict-mcp-config` ignores `.mcp.json`, and `--disable-slash-commands` turns skills off.
- Our reviewer agent and instructions come from the sandbox image, through `--agents` and `--append-system-prompt-file`.
- **Isolation test (3e):** a fixture repository with hooks in `settings.json` and `settings.local.json` that write a marker file, plus marked `CLAUDE.md` files (root and nested), a skill, an agent and an MCP server. After a run, no marker file exists and no marker text from those loaders reached the fake API. A control run without our flags must show the markers, or the test proves nothing.
- Tried on 2026-12-16 with 2.1.348: with these flags no hook ran, and no repository agent or skill reached the API; without them they did. `CLAUDE.md` didn't load even in the control, so the 3e test still has to find a control that loads it.

### How `claude -p` runs

`ClaudeCliRunner` implements `AgentRunner`. No shell; arguments are an array built by the broker from the job type and limits, so a compromised worker can't choose flags:

```
claude -p <prompt> --output-format stream-json --verbose
  --max-turns <n> --max-budget-usd <n>
  --tools <read-only list> --allowedTools <same list>
  --permission-mode dontAsk --restricted --setting-sources ""
  --strict-mcp-config --disable-slash-commands
  --agents <ours> --append-system-prompt-file <ours>
  --add-dir <repo> --no-session-persistence
```

- Environment: `ANTHROPIC_BASE_URL` (the gateway), the per-job credential in `ANTHROPIC_API_KEY` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.
- Tools for `security_review`: Read, Grep, Glob and the subagent tool. No Bash, Edit, Write or web tools.
- Never `--dangerously-skip-permissions` or `bypassPermissions`; a test fails if either ever appears. Repository settings that ask for bypass mode had no effect in the spike, with or without an explicit `--permission-mode`; the image also disables it in managed settings as a second barrier.
- `--bare` was considered and rejected: it skips hooks, but it also removes Grep, Glob and the subagent tool.
- Every stream line is untrusted and validated with zod. The final result must contain one JSON block matching the findings schema; otherwise the job fails and keeps the raw text.
- **Limitation:** our `security-reviewer` agent expects Bash for `git diff` and the scanners. The copy in the image is adapted: this version reviews a whole commit by reading files only.

## Spike results (2026-12-16)

Throwaway code and containers, all removed. Claude Code 2.1.348, gVisor `release-20261207.4` inside a nested Docker 29, a fake Anthropic API and a dummy token. The fixture repository was hostile: its settings asked for `bypassPermissions`, allowed all Bash and added a hook. Nothing was sent to Anthropic. These runs used the first design (a subscription token, and the repository's project settings loaded).

| #   | Question                                 | Result                                                                                                                                                                                                           |
| --- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a  | Does the CLI work through the gateway?   | **Partly tested.** With a placeholder in `CLAUDE_CODE_OAUTH_TOKEN`, the CLI sends it as `Authorization: Bearer`, with the OAuth `anthropic-beta` value, so the gateway can swap it. Not tried with a real token. |
| 1b  | Do the subscription terms allow it?      | **No** (decided 2026-12-16). See below.                                                                                                                                                                          |
| 2   | Does `--tools` limit subagents?          | **Yes.** `security-reviewer` asks for Bash, wasn't offered it, and a forced call was refused.                                                                                                                    |
| 3   | Are all flags accepted?                  | **Yes.** `--max-turns` and `--max-budget-usd` both stop a run, but `--max-turns` ignores subagent turns, and the budget is checked only after a call (a $0.001 cap ended at $0.0025).                            |
| 4   | Does gVisor work with the job's network? | **Yes, with two changes** (above): an isolated gateway mode and a fixed host entry. The internet, GitHub, other jobs and the host were then unreachable; memory and process limits held.                         |
| 5   | Can the repository turn on bypass mode?  | **No.** Its allow rules were ignored too. Its hook did run.                                                                                                                                                      |

**Item 1b.** The approver read Anthropic's [legal page](https://code.claude.com/docs/en/legal-and-compliance) and decided that service use needs an API key, and that a gateway holding a Claude.ai token counts as intermediating it. The gateway therefore uses an API key. With `ANTHROPIC_API_KEY` set, the CLI sends it as `x-api-key`, so the gateway can swap it. Still to be tried with a real key, in the 3e smoke test.

## Acceptance criteria

1. One API call on a connected repository starts a review, and its validated findings end up in the database. Viewers get 403. (The button is Phase 4.)
2. An end-to-end test covers API, queue and worker with a fixture repository and a runner that replays recorded stream-json output.
3. Idempotency behaves as described below.
4. The turn, cost and time limits each end the job and destroy the container.
5. Invalid agent output gives a failed job with the raw text: no findings, no repair.
6. SSE needs a session and access to the run, resumes from `Last-Event-ID`, and closes soon after the session is revoked.
7. A hostile tarball (absolute path, `..`, a link pointing outside, over a limit) fails the job and writes nothing outside the work directory.
8. Tests show the sandbox holds no GitHub, Anthropic, database or Redis secret, and reaches only the gateway.
9. A repository whose hook writes a marker file is reviewed, and the marker doesn't appear.
10. A repository that hides a file with `export-ignore`, or changes one with `export-subst`, fails the job. Submodules and Git LFS pointers are listed as not reviewed.
11. A crashed worker or a lost enqueue never runs a job twice or leaves it running forever.

## Decisions (approved 2026-12-16)

| #   | Decision                            | Choice                                                                                                                                                        |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Sandbox host                        | A separate small VM for the broker and gateway. Sharing the VPS is cheaper, but a sandbox escape or broker compromise could then reach MySQL and the App key. |
| 2   | Model credential                    | An Anthropic API key, held only by the gateway. (First approved as the OAuth token; changed after the spike.)                                                 |
| 3   | Split                               | Five PRs, 3a to 3e.                                                                                                                                           |
| 4   | Schema                              | Five new tables and one nullable column, additive only (below).                                                                                               |
| 5   | Dependencies                        | `bullmq` (api and worker) and `zod` (worker). Both are in the spec; exact versions are confirmed when they are added.                                         |
| 6   | `POST /users` and `Idempotency-Key` | Leave it out for now: hashing its body would store a fast, crackable hash of the password.                                                                    |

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

Added while building 3b, inside the approved tables:

- **Run and Job:** `createdAt` and `updatedAt`; **Job** also `startedAt` and `finishedAt`. The lease can't outlive the time limit without a start time.
- **Job:** `sourceTokenIssuedAt` (one token per job) and `turns`.
- **Run:** index `(startedById, createdAt)`, for the per-user limits.
- **Finding:** `createdAt`, `updatedAt` and index `(jobId)`. **JobEvent:** `createdAt`. **PullRequest:** index `(runId)`.

## Steps

One commit each, with its tests.

### PR 3a: idempotency

1. `IdempotencyKey` migration, grants and privilege tests.
2. Idempotency service and the shared header schema. Tests: replay, 422, rollback, concurrent requests.
3. CORS headers and the route-scan check for `@Headers`. _(Built as: Nest's `@Headers()` can't take a pipe, so the scan refuses it and `@RequiredIdempotencyKey()` validates the header.)_

The first endpoint that uses it arrives in 3b; until then a test-only controller covers it.

### PR 3b: runs, queue and internal API

From the 3a security review:

- `apply` stays short and database-only (no GitHub or Redis calls inside the transaction), because a waiting duplicate holds the user's row lock and a database connection. Add a test that disables a user while a duplicate request waits.
- Limit how many reviews can be active per repository and per user, and how often a user can start one. Idempotency stops accidental repeats, not new keys.

1. Shared contracts for jobs, findings and events; audit actions.
2. `Run`, `Job`, `JobEvent`, `Finding` and `PullRequest.runId` migration; grants.
3. `POST /repositories/:id/security-reviews` (operator, approver, admin; key required); run and findings reads.
4. BullMQ producer and sweeper (which also prunes expired idempotency keys). Tests: crash between commit and enqueue, duplicate delivery.
5. `worker` access rule and route-scan rules.
6. Internal routes. Tests: stale lease, replayed sequence number, disabled repository.
7. One-repository `contents: read` token in `github-app.client.ts`.

### PR 3c: worker

1. Environment config, API client, queue consumer.
2. File list and tarball download (redirect rule, limits) and token revocation.
3. `AgentRunner`, stream parser and result parser; the replay runner lives under `test/` only.
4. Limits and failure paths; the end-to-end test.

Built as follows, where the plan left it open:

- The worker keeps the tarball in memory (at most 100 MB, one job at a time) and revokes the token before the agent starts.
- The file check (`check-source.ts`) is written and tested now, and moves into the sandbox image in 3e. It also fails on a file that isn't on GitHub's list.
- Honest repositories that fail the check, because only the two approved changes are undone: files with mixed line endings under `eol=crlf`, files with `working-tree-encoding`, and repositories that turn on GitHub's "include Git LFS objects in archives".
- The runner gets no prompt, tools or flags, only the job type and limits. The broker chooses the rest.
- The worker counts subagents' calls as turns and stops the job past the limit. It can't stop at the cost limit by itself, because the CLI reports the cost only at the end. The CLI's own budget and the gateway (3e) do that.
- `ioredis` became a direct dependency of the worker (approved 2026-12-16): BullMQ needs it to connect. It is the version the API already uses.
- `FailureReason` has a new value, `user_disabled` (approved 2026-12-16): disabling a user cancels the reviews they have queued, and a start checks the user again. `user_role_lost` does the same for a user who loses the operator role (a separate PR after 3c).
- The worker runs one job at a time (`concurrency: 1` in `apps/worker/src/jobs/job-consumer.ts`). That limit is per worker process: two worker containers would run two jobs. Whether a global limit is needed is a decision for 3e.
- `main.ts` has no runner yet, so a deployed worker takes no jobs, even with a token.

### PR 3d: live events

1. `GET /runs/:id/events` with `Last-Event-ID`.
2. Periodic session re-check, connection cap, heartbeat.

Built as follows, where the plan left it open:

- The access token is looked up again before every read, and at least every 5 seconds, with the same rule as any request. So a stream ends within about 5 seconds of its access token (15 minutes). A client that is still signed in reconnects and resumes.
- The end of a run is sent from the `Run` row, not from the worker's `job_finished` event: the API can end a job without one, and can turn a reported success into a failure.
- Findings are marked `provisional` in the stream. Only `GET /runs/:id/findings` has results.
- Limits: 10 streams per user and 500 per API process. A client that stops reading is cut off after 20 seconds.
- The worker keeps the agent's final answer out of the log, because an answer that fails validation must not reach browsers. A text is logged only once a tool call follows it, or when the run ends without an answer.

### PR 3e: sandbox and real runner

**Gate:** show the final sandbox section to a human and wait for their review before starting.

1. Model gateway, with tests for the model list and the `max_tokens` cap.
2. Broker. It spawns the `docker` CLI with an argument array, so no extra package.
3. Tarball extractor and file check (paths and blob hashes), with hostile-archive, `export-ignore`, `export-subst` and LFS pointer tests. Our agent kit for the image. Sandbox and worker Dockerfiles (pinned CLI version).
4. `ClaudeCliRunner` and the argument builder.
5. Isolation tests (including the marker-file repository), orphan cleanup, docs and a human-run smoke test.

Real jobs stay off until 3e is merged and the infrastructure is approved.

## Requirements for Phase 4 (web)

- **Finding text is untrusted model output**, and a reviewed repository can influence it. Render every field (title, description, exploit scenario, fix, file, category) and the live log as **plain text**: no markdown, no raw HTML, no `dangerouslySetInnerHTML`, and no automatic links. A URL in the text stays text.
- Links in the UI are built only from our own data (repository, commit, pull request number), never from the model's text.

## Human-owned changes before real jobs run

- `deploy/docker-compose.yml`: split the shared `.env` (rated HIGH in `docs/follow-ups.md`), set `NODE_ENV=production`, add the new services and networks, restrict the Redis user.
- The sandbox host with `runsc` installed, and the new images in `deploy.yml`.
- Re-run the app user's grants after each migration.
- `.env.example`: `ANTHROPIC_API_KEY` (gateway only) in place of `CLAUDE_CODE_OAUTH_TOKEN`, the new worker, broker and gateway variables, and `TOKEN_ENCRYPTION_KEY` (below).

### `TOKEN_ENCRYPTION_KEY`

The placeholder `change-me-32-byte-base64-key` doesn't stop the API starting: no code reads the variable, and the config schema ignores unknown ones (checked by running `loadEnv` with and without it). Phase 3 stores no tokens, so it doesn't need the key. The placeholder would fail once something validates it, because it decodes to 21 bytes and AES-256 needs 32. Use an empty value, with the comment on its own line:

```
# api only. Unused until the app stores a token. 32 random bytes in base64: openssl rand -base64 32
TOKEN_ENCRYPTION_KEY=
```

## Risks

- A malicious repository can still influence its own review: the model reads its files, and text in them can try to mislead it.
- The flags that ignore the repository's configuration belong to the pinned CLI version. Re-run the isolation test on every CLI upgrade.
- API usage is billed per token, so the gateway's caps are also the budget control until Phase 7.
- The broker has root-equivalent power on its host, which is why it runs on a separate VM (decision 1).
- Submodules and Git LFS content are never reviewed. The run says so, but someone has to read it.
- **GitHub's tarball can leave out or change files.** Comparing paths and blob hashes with GitHub's list fails the job in both cases (`export-ignore`, `export-subst`). The list comes from the same place as the tarball, so this catches a hostile repository, not a compromised GitHub.
- The tarball is hostile input. It is opened only inside the sandbox, so a bug in the extractor or the decompressor is contained there, next to no real secret.
- The worker still handles the raw bytes and follows one redirect. The fixed host list, the size limit and dropping the `Authorization` header cover that.
- The worker, broker and gateway add credentials to create, store and rotate.
- A blocked duplicate request holds a database connection for up to 3 s.

## Out of scope

The web UI; the explain, plan, fix and check jobs; reviews of a diff; GitHub write tokens; daily budgets; per-repository visibility; more than one API host; `AgentSdkRunner`.
