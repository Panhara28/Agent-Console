# Phase 2 plan: GitHub App integration

Status: **approved** (2026-12-15), with decisions 1–6 as proposed and the additions marked _(added at approval)_.
Two PRs: **2a** `feat/phase-2a-github-webhooks`, then **2b** `feat/phase-2b-connect-repository`.

## Goal

The API receives signed GitHub webhooks and stores pull requests, CI status and deployments for connected repositories (2a). An admin can connect or disable a repository through a least-privilege GitHub App, and signed-in users can list repositories and their PRs with CI status (2b).

## Acceptance criteria

1. Valid signature: 200 and the state is stored. Invalid, missing or malformed signature: 401 and nothing is written.
2. Replays (same delivery id, or the same body under a new id): 200 `duplicate`, with no state change and no audit row. A delivery that failed with a 5xx can be redelivered.
3. Out-of-order events never roll state back.
4. Body over 1 MB: 413. Compressed body: 415. Signed but malformed: 400.
5. Unknown or disabled repository, or an unhandled event or action: 200 `ignored`, nothing stored.
6. (2b) Connect and disable: 401 without a session, 403 for viewer, operator and approver, 2xx for admin, audited in the same transaction. An installation with too many or too few permissions gets 409.
7. The webhook secret, signatures, bodies, the App key and tokens never appear in logs, responses or audit rows.
8. The route scan fails if `@SkipCsrf()` is on any route that doesn't verify a webhook signature _(added at approval)_.
9. Webhook tests use real GitHub example payloads as fixtures _(added at approval)_.

## Decisions

| #   | Decision                | Choice                                                                                                                                                                                                                       |
| --- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `deployment_status`     | Needs **Deployments: read**, added to BUILD_PROMPT 5.4. Read-only, and Phase 6 needs it too.                                                                                                                                 |
| 2   | "Linked to runs"        | `Run` doesn't exist until Phase 3, so **the link is added there** (nullable `PullRequest.runId`). Phase 2 stores the head branch, head SHA and head repository id needed to backfill it.                                     |
| 3   | Split                   | Two PRs. 2a has no new dependency and makes no outbound calls.                                                                                                                                                               |
| 4   | Dependencies (2b only)  | `@octokit/auth-app` 8.3.1 and `@octokit/request` 10.0.19, not the full `octokit` package.                                                                                                                                    |
| 5   | Schema                  | Five new tables, additive only: `Repository`, `PullRequest`, `CiCheck`, `Deployment`, `WebhookDelivery`.                                                                                                                     |
| 6   | Missing GitHub settings | The API refuses to start in production. Elsewhere they are optional, and the affected endpoints answer 503.                                                                                                                  |
| 7   | Replay protection       | `X-GitHub-Delivery` and `X-GitHub-Event` are **not** covered by the signature, so a captured body could be resent under a new id. Deliveries are unique by id **and** by body SHA-256, and updates only move state forward.  |
| 8   | Duplicate reply         | 200 `{status:"duplicate"}`, not 409: GitHub would show a harmless manual redelivery as failed.                                                                                                                               |
| 9   | Webhook secret length   | At least 32 characters in production, 16 elsewhere (the CI-only value has 22).                                                                                                                                               |
| 10  | CI status               | Computed on read from `CiCheck` rows (2b), not stored on the PR. `workflow_run` covers GitHub Actions; `check_suite` covers other CI apps, skipping `github-actions` so it isn't counted twice.                              |
| 11  | Fork PRs                | A PR may be linked to a run only if its head repository is the connected repository: a fork can use any branch name. Phase 3 must also compare the branch name exactly in code, because the database collation ignores case. |
| 12  | Installation ids        | Never taken from a browser redirect (they can be faked). The API looks the installation up with the App's own credentials.                                                                                                   |

## Design (2a)

### Request path

- `configureApp` adds a raw body parser before the JSON parser, only for `POST /webhooks/github` (exact path): 1 MB limit, no decompression. Any other spelling of the path reaches the JSON parser, so the guard sees no raw body and answers 401.
- `WebhookSignatureGuard` (route level, so it runs before any pipe) requires a raw body and `X-Hub-Signature-256` matching `sha256=` plus 64 lowercase hex characters, and compares 32-byte digests with `timingSafeEqual`. JSON is parsed only afterwards. Unconfigured secret: 503.
- Failures are logged at most once a minute, with a count, so a flood can't push real logs out. They aren't audited (unauthenticated callers could fill the table).
- Handler: `@Public() @SkipCsrf() @Audited("github.webhook_processed")`. The route scan requires `WebhookSignatureGuard` **on the same handler** as `@SkipCsrf()`.
- Payload schemas live in the API and drop unknown fields instead of refusing them, because GitHub adds fields. This is the one exception to the `.strict()` rule.

### Processing

1. Validate the payload for its event. Look up the repository by GitHub repository id **and** installation id. No match, or disabled: `ignored`.
2. In one transaction (with `retryOnWriteConflict`): lock the repository row (`FOR UPDATE`) and re-check `disabledAt`, which puts events for one repository in order; insert the delivery (a unique violation answers `duplicate`); apply the ordered update; write the audit row (actor `system` / `github`).
3. Never store the payload.

### Ordering rules

- Pull request: apply unless the stored `updated_at` is newer.
- Workflow run: higher attempt wins, then completed over not completed, then `updated_at`.
- Check suite: apply unless the stored `updated_at` is newer.
- Deployment: higher status id wins.

### Schema

Ids are uuid v7 `Char(36)`, dates `DateTime(3)`, GitHub ids `BigInt`. See `schema.prisma` for column sizes. No URLs are stored: they're built from owner, name and number, and a deployment's `environment_url` is controlled by the repository.

## Steps

### PR 2a

1. `docs`: this plan and the BUILD_PROMPT 5.4 change.
2. `feat(shared)`: the `github.webhook_processed` audit action.
3. `feat(api)`: five tables and the migration; grants and privilege tests.
4. `feat(api)`: `GITHUB_WEBHOOK_SECRET` in the environment config.
5. `feat(api)`: raw parser, signature guard, controller, route-scan rule for `@SkipCsrf()`.
6. `feat(api)`: replay protection and `pull_request`.
7. `feat(api)`: `workflow_run` and `check_suite`.
8. `feat(api)`: `deployment_status`.
9. `test(api)` and `docs`: log-hygiene canaries, README, deploy notes, smoke test, follow-ups.

### PR 2b

1. `feat(shared)`: repository contracts.
2. `feat(api)`: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY_BASE64` (an RSA key of at least 2048 bits, never echoed).
3. `feat(api)`: Octokit dependencies and `github-app.client.ts`, the only file that imports them. Fixed host `https://api.github.com`, redirects refused, 5 s per call, no retries. Jest needs a transform for these ESM-only packages.
4. `feat(api)`: `POST /repositories` (admin). Looks the installation up by owner and name, checks suspension, events and permissions (nothing beyond BUILD_PROMPT 5.4), then reads the repository with a token for that one repository with `metadata: read`. Tokens are never stored. Not installed: 404 with the App's install link.
   _(Built as: always 200, because connecting again also refreshes or re-enables a repository.)_
5. `feat(api)`: `POST /repositories/:id/disable` (admin).
6. `feat(api)`: `GET /repositories` and `GET /repositories/:id/pull-requests` with the CI status.
7. `test(api)` and `docs`: key and token canaries.
8. **Before merge:** a human runs the live smoke test in `docs/github-app-smoke-test.md` _(added at approval)_.

## Risks

- **Grants:** the new tables need the app user's grants re-run after the migration; until then webhooks fail. Keep the App's webhook inactive until that's done.
- **Worker secrets:** the production compose file shares one `.env`, so the worker would receive the webhook secret and later the App key. Split it first.
- **Unauthenticated load:** up to 1 MB is buffered before the signature check. Rate-limit the path at the reverse proxy.
- **Same-second events:** GitHub timestamps have one-second precision, so two PR events from the same second that arrive out of order can leave older state until the next event.
- **Rollback:** the previous version ignores the new tables but answers 404 to webhooks. Redeliver the missed ones from the App's settings.

## Out of scope

`Run` and the PR link; importing existing PRs on connect; installation removed, suspended and repository renamed events; pruning old delivery rows; per-repository visibility; the web UI; `deploy/`, `deploy.yml` and the env example file. Follow-ups are in `docs/follow-ups.md`.
