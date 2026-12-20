# Phase 5 plan: fix flow with approval gates

Approved by the user on 2026-12-19 (run model, edit approach, CI-secrets risk and the defaults below).

## Goal

An operator clicks **Fix it** on an open finding. A `plan_fix` job writes a plan, which waits as `awaiting_approval`. A different person with the approver role approves it, or rejects it with a reason. Approval starts `implement_fix`. The agent's edits come back as a validated change set. The **API** pushes them to a new branch and opens a **draft** pull request through the GitHub App. The PR is linked to the run and shown with its CI status. Nothing in the app ever merges.

## Decisions

- **Two linked runs.** `plan_fix` ends `succeeded` with a `FixPlan` row `awaiting_approval`. Approval creates a separate `implement_fix` run. Both carry `findingId` and the reviewed `commitSha`. A plan waiting for days doesn't use up the requester's active-run slots.
- **Edits happen in our sandbox code.** The agent keeps the read-only tools (Read, Grep, Glob, Agent). It ends its answer with one JSON block of exact edits (`replace`, `create`, `delete`). The sandbox entry point, which is our code, applies them to the verified `/work/repo` and emits the change set. Nothing outside the sandbox reads repository content.
- **The API pushes, never the worker.** The worker only has the `contents: read` source token. A new internal route takes the change set. The API mints a one-repository token with exactly `contents: write` and `pull_requests: write`, creates blobs, a tree, a commit on the reviewed commit, a **new** branch `agent-console/fix-<runId>`, and a **draft** PR. It revokes the token in a `finally`.
- **No GitHub App permission change.** `installation-rules.ts` already requires both. `workflows` is absent, so GitHub refuses commits that touch `.github/workflows`.
- **Write allowlist** in `guardedFetch`: only token calls, blobs, trees, commits, a ref create under `refs/heads/agent-console/`, and a PR create. Merge, ref updates and deletes, auto-merge and GraphQL are refused before they are sent.
- **Separation of duties.** The user who started the plan run can't approve it (403 `self_approval_forbidden`). The setting `APPROVAL_SEPARATION_OF_DUTIES` (default `true`) turns it off; the audit row then records `selfApproved: true`. The requester may reject their own plan.
- **Finding status.** `open` → `fixing` on Fix it. Back to `open` when the plan fails, is rejected or expires, when the implement run fails, or when the PR is closed unmerged. `fixed` when the PR is merged.
- **Base commit:** the reviewed commit. The PR targets the default branch at publish time.
- **PR and commit text come only from our data.** No model text, so nothing can @mention, link or use a closing keyword.
- **Limits.** `plan_fix`: 30 turns, $2, 15 minutes. `implement_fix`: 60 turns, $5, 30 minutes. Change sets: at most 20 files, 256 KB each, 1 MB in all, UTF-8 text without NUL. Both count in the daily budgets.
- **Plans expire** after 7 days (the sweeper).
- **Draft PRs only.** If GitHub refuses a draft, the run fails (`publish_failed`).
- **Tests aren't run in the sandbox** (no Bash). The PR's CI is the test.
- **Denied paths:** `.github/**`, `.claude/**`, `**/CLAUDE.md`, `.gitmodules`, `.gitattributes`, `.mcp.json`, anything in `.git`. One shared function, `changePathProblem`, applied in the sandbox, the worker and the API.

## Steps (one PR each, about 10 files)

1. **5a-1** Contracts and schema (migration `fix_flow`: `plan_fix`, `implement_fix`, `publish_failed`, `FixPlan`, `Approval`, `FixChange`), shared `fixes.ts`, audit actions, allowed stages. This PR.
2. **5a-2** Fix it and plans in the API: `POST /findings/:id/fix`, plan stored on success, `GET /runs/:id/fix`, finding status.
3. **5a-3** Approve and reject: the `fixes` module, the setting, the plan expiry in the sweeper.
4. **5a-4** GitHub write client with the allowlist.
5. **5a-5a** Change-set intake: `POST /internal/jobs/:id/change-set` (2 MB), stored in `FixChange`, checked against the approval in the database. **5a-5b** Publishing (the API calls `publishChange` for a succeeded run), PR linking, and the webhooks that set `fixed` or `open`.
6. **5b-1** Sandbox and broker: `plan-fix.md`, `implement-fix.md`, the edit applier, the new types.
7. **5b-2** Worker: plan and implement paths, sending the change set.
8. **5c-1** Web: Fix it, the plan panel, Approve and Reject.
9. **5c-2** Web: the implementation run, the PR card with CI status.
10. **5c-3** Acceptance e2e (GitHub faked, including rejecting a plan, self-approval refused, no merge call) and docs.

## Security rules

- Approvals are made only through session routes with approver roles. No `/internal` route writes `Approval` or `FixPlan.status`; a test scans the routes.
- The write token lives only in the API process for one publish, narrowed to one repository and two permissions, revoked in a `finally`, never logged or sent to the worker.
- The worker and the API never call a merge endpoint; a lint test checks it.
- Plan text, summaries and paths are untrusted: React text nodes only, never in PR text, `href` or `title`. The plan reaches the implement sandbox as fenced JSON data after the fixed task text.
- The change set is validated three times with the same rules: in the sandbox, in the worker and in the API.

## Risks and human-owned prerequisites

- **HIGH, accepted with a prerequisite:** the target repository's CI runs agent-written code on a branch in the same repository, with that repository's secrets. Blocking `.github/**` doesn't stop edits to scripts, tests or `package.json`. Every connected repository must keep its secrets behind GitHub environments with required reviewers, or out of branch and PR workflows.
- Branch protection on the default branch (require a PR and a review, no bypass for the App) is the only thing stopping a merge from the GitHub UI. The App can't check it.
- Draft PRs on private repositories need a paid GitHub plan.
- A crash between creating the branch and opening the PR leaves an orphan `agent-console/*` branch. It is audited; nothing deletes it.

## Requirements for later steps (from the 5a-1 security review)

- **5a-2 / 5a-3:** every state change is a conditional update in the same transaction: `open` → `fixing` only `where status = open` (two Fix it clicks), and the plan's `awaiting_approval` → `approved` or `expired` only `where status = awaiting_approval` with count 1 (approve against expire, and the sweeper). Check self-approval against the plan run's `startedById`, and re-check the approver's role and disabled state inside the transaction.
- **5a-3:** the plan expiry and reject must ship before, or with, the worker that can finish a plan (5b-2): a finished plan keeps its finding in `fixing` until then. Extend the reopening to a failed `implement_fix`, and (5a-5) to a PR closed unmerged.
- **5a-5 / 5c:** the implement run is started by the approver. Check separation of duties against both the plan run's requester and the plan-stage approver, so the requester can't approve a later stage. Give the implement job the plan from the row and check its sha256 against `planSha256` in the `fix_plan.approved` audit row. A succeeded implement run whose PR never opens must also free the finding.
- **5a-5 (from the 5a-4 review):** publish one change at a time per repository (the token library shares an in-flight token between concurrent calls, so one publish's revoke would cut the other). Record `GitHubError("not_draft")` with its `pullRequestNumber` and show it for a human to close (the allowlist forbids closing it). After a timeout on the pull request call, look for an open PR from the branch before marking the run failed. Compose the title, body and commit message on the server, never from agent text.
- **5a-5b (from the 5a-5a review):** publish only when the run is `succeeded` and `FixChange.jobId` is that run's succeeded job; re-check the plan, the approval, the finding's status and that the repository is enabled, under the same locks. Take every mode and every create-or-modify from the base commit's tree (the worker's `mode` and `action` are hints), and show any mode change on the PR card. Clear `content` of the rows of failed runs. The reverse proxy rule for `/internal/` must ignore case and normalize paths.
- **After 5a-5b (accepted, to revisit):** the repository being disabled during a publish still lets that PR open, and its webhooks are then ignored, so the finding stays `fixing` (reopen or flag `fixing` findings when a repository is disabled). `not_draft` is stored as `github_refused` with the PR number (a `FixPublishError` value needs a migration). A stuck publish is audited as `github_refused`. Publishing is one process at a time per repository.
- **5a-5:** before any GitHub write, check in the database that an `Approval` with decision `approved` exists for the plan run, that `FixPlan.status = approved` and `implementRunId` is this run (`not_approved` otherwise). Take each file's `mode` from the base tree in the API, not from the worker. Refuse to modify or delete anything that isn't a 100644 or 100755 blob (a `sha: null` on a tree path deletes a whole directory). Set the stage `pull_request` from the API on publish: nothing may treat the worker's stage report as proof of publishing. Flag, on the PR card, the files that the plan didn't list.
- **5b-1:** cap the agent's output before `JSON.parse` in the sandbox (the edit schema allows far more than a change set may hold). Open files with `O_NOFOLLOW`, refuse a path with a symbolic link in any parent directory or one whose real path leaves `/work/repo`. Refuse a `create` whose case-folded, NFC path collides with an existing tree entry.
- **After 5b-1b (accepted, to do later):** `package.json` itself may still be edited (dependencies and scripts): only the prompt forbids it, and the approver reviews the draft PR; lock files, `.npmrc`-style files and `.husky` are refused in code. Case folding is NFKC plus lower case, not full Unicode folding. **5b-2 must:** accept the sandbox's `change_*` lines only after the CLI's `result` line, expect N `change_file` lines then one `change_end` with `files === N` (or one `change_refused`) and nothing after, only when the broker ended with exit 0 and reason `exited`, parse each with `SandboxChangeMessageSchema` and the whole with `ChangeSetSchema`, never build a change set from the result text, and not pass `change_*` lines through the stream parser as agent events. Files outside `plan.files` are flagged by the API (5a-5), not the sandbox.
- **5c-1:** the approver sees the plan through `UntrustedText`, which shows control and direction characters as escapes.

## Out of scope

Running tests or a review inside the sandbox; Edit, Write or Bash tools for the agent; updating a PR after review comments; regenerating a plan with feedback; deleting branches; the Phase 6 deployment view; diffs in the UI.
