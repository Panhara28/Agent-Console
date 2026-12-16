# Build prompt: Agent Console

How to use this file: put it in the root of the new repo, start `claude` there, and type:

> Read BUILD_PROMPT.md and CLAUDE.md. Start with Phase 0 using the feature-workflow skill. Show me the plan and wait for my approval before writing code.

Then run **one phase per pull request**. When a phase is merged, type: `Continue with the next phase of BUILD_PROMPT.md`.

---

## 1. What we are building

**Agent Console** is a web application that lets a software team run Claude-powered development agents by clicking buttons instead of chatting.

A user can:

1. **Connect a GitHub repository.** The agent kit (instructions, agents, skills, hooks) is ours and ships in the sandbox image.
2. **See the pipeline** for every piece of work as a live diagram: Plan → Code → Test → Security review → PR → CI → Merge → Staging → Production.
3. **Run a security review** with one click. The results appear as **finding cards** (severity, location, issue, how it could be exploited, suggested fix). Each card has buttons:
   - **Fix it**: runs the `feature-workflow` skill on that finding and opens a draft PR
   - **Explain**: answers whether the finding is really exploitable in this codebase
   - **Ignore**: requires a reason, which is stored in the audit log
4. **Approve the human steps** in the UI: approve a plan, then follow links to merge and to approve production in GitHub.
5. **Watch live logs** of what the agent is doing, and see the PRs, CI status and deployments it produced.

The agent must follow the SOP, security review and DevOps rules in **our** agent kit, which ships in the sandbox image. A connected repository's own Claude Code settings, hooks, `CLAUDE.md`, skills and agents are never loaded: they are untrusted content to review, not instructions (changed 2026-12-16).

## 2. Tech stack (fixed, don't substitute without asking)

- **Monorepo:** pnpm workspaces + Turborepo
  - `apps/web`: Next.js (App Router), TypeScript, shadcn/ui, TanStack Query, React Flow (pipeline diagram)
  - `apps/api`: NestJS, Prisma, MySQL 8, BullMQ, Redis, Server-Sent Events for live updates
  - `apps/worker`: Node.js + TypeScript worker that consumes BullMQ jobs and runs the agent through an **`AgentRunner` interface** (see "Agent runner" below)
  - `packages/shared`: zod schemas and TypeScript types shared by all apps (jobs, findings, events)
- **GitHub:** a GitHub App (Octokit), verified webhooks, short-lived installation tokens
- **Hosting:**
  - `web` on Vercel
  - `api`, `worker`, Redis and MySQL on a VPS with Docker Compose
- **Tests:** Jest (unit), Supertest (API e2e), Playwright (web e2e)

## 3. Architecture

```
Next.js (web) ──HTTPS──► NestJS (api) ──BullMQ──► worker (AgentRunner, one Docker sandbox per job)
     ▲                      │   ▲                     │
     └──── SSE events ──────┘   └──── job events ─────┘
                            │
               MySQL (Prisma) · Redis · GitHub App (webhooks + Octokit)
```

- The **web** app never talks to GitHub or Anthropic directly. Everything goes through the API.
- The **API** owns authentication, roles, approvals, the job queue, webhooks and the audit log.
- The **worker** downloads the repo at an exact commit and passes it unopened into a fresh, throwaway sandbox for each job, runs the agent through `AgentRunner` with our own agent kit, streams events back, and pushes only to a new branch.

### Agent runner

The worker never calls a model directly. It calls an `AgentRunner` interface (defined in `apps/worker`, with its event types in `packages/shared`): it takes the working directory, the prompt, the allowed tools and the limits, and returns a stream of events plus a final result (text, turns used, estimated cost, exit status).

- **First implementation: `ClaudeCliRunner`.** It spawns the Claude Code CLI as a child process (no shell, arguments passed as an array):
  `claude -p <prompt> --output-format stream-json --verbose --max-turns <n> --allowedTools <list>`
  - Authentication is an Anthropic API key (`ANTHROPIC_API_KEY`) held only by the model gateway, never by the worker or the sandbox. The sandbox gets a per-job gateway credential that the gateway swaps for the key (see `docs/plans/phase-3.md`; changed 2026-12-16 from a subscription token, which a gateway may not hold). `CLAUDE_CODE_OAUTH_TOKEN` is used only by this repo's own CI.
  - It runs from an empty directory outside the unpacked repo, with the repo added as readable data. None of the repo's Claude Code configuration is loaded; only our agent kit is.
  - `--allowedTools` is an explicit per-job-type list (for example, `security_review` and `explain_finding` get read-only tools). Never `--dangerously-skip-permissions`, and never a `bypassPermissions` permission mode.
  - It parses the stream-json lines, validates each event with zod, and turns them into `log` / `stage_changed` events. It kills the process (and the sandbox) when the time limit or the cost cap is reached, using the cost reported in the stream. That number comes from inside the sandbox, so the cap that counts is the one the model gateway enforces.
  - Set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` so the CLI makes no telemetry or update calls.
  - The CLI (`@anthropic-ai/claude-code`) version is pinned in the sandbox image. Verify flag names against that version in Phase 3.
- **Later option: `AgentSdkRunner`**, using the Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) with the same gateway and API key. It must implement the same interface and pass the same tests, so switching is a configuration change.

### Data model (starting point; the planner may refine it)

- `User`, `Role` (viewer, operator, approver, admin)
- `Repository` (GitHub installation id, owner/name, default branch, enabled)
- `Run`: one piece of work, such as "security review of main" or "fix finding #3"; has a type, status, current pipeline stage, timestamps, cost
- `Job`: a queued agent execution belonging to a run; has status, attempt count, logs pointer, token usage, cost
- `Finding`: severity, category, file, line, title, exploit scenario, fix, status (open, fixing, fixed, ignored), fingerprint (for de-duplication)
- `Approval`: run, stage, decision, user, comment, timestamp
- `PullRequest`: number, url, state, CI status, linked run
- `AuditLog`: actor (user or agent), action, target, metadata, IP address, timestamp; append-only

### Job types

| Job | What the worker does | Output |
|---|---|---|
| `security_review` | runs the `security-reviewer` subagent on the repo or a diff | `Finding[]` as JSON (validated with zod) |
| `explain_finding` | read-only analysis of one finding | a markdown explanation and an "exploitable: yes/no/unsure" verdict |
| `plan_fix` | runs the `planner` subagent for one finding | a plan, with status `awaiting_approval` |
| `implement_fix` | starts only after the plan is approved: runs the `feature-workflow` skill and pushes a branch | a branch and a draft PR |
| `run_checks` | runs the `test-runner` subagent | a test report as JSON |

**Structured output:** take the final `result` from the stream-json output and ask the agent for a single fenced JSON block in it (or use the runner's structured-output option if it has one), then parse it and validate it with zod. Store invalid output as a failed job with the raw text. Never guess or repair it silently.

## 4. Phases (one PR each)

Each phase must meet the Definition of Done in `CLAUDE.md` and pass CI and the security workflow.

**Phase 0: Scaffold and guardrails**
- Create the monorepo with the three apps and `packages/shared`. Add the root scripts `lint`, `typecheck`, `test`, `build`.
- Make the CI, security and Claude workflows in this repo pass.
- Write `docker-compose.dev.yml` with MySQL and Redis for local development.
- **Accept when:** `pnpm i && pnpm lint && pnpm typecheck && pnpm test && pnpm build` all pass, and so does CI.

**Phase 1: API foundation**
- Prisma schema and migrations for the data model.
- Authentication (email + password with argon2, httpOnly secure cookies, refresh-token rotation) and role checks with a NestJS guard. **Deny by default:** any route without an access rule is refused.
- An audit-log service that every state-changing endpoint uses.
- **Accept when:** e2e tests cover login, refresh, logout, role denial, and that audit rows are written.

**Phase 2: GitHub App integration**
- An endpoint to install and connect a repo. A webhook endpoint that verifies `X-Hub-Signature-256` with a timing-safe comparison, rejects replays (de-duplicated by delivery id), and handles `pull_request`, `check_suite`, `workflow_run` and `deployment_status`.
- Store PRs and CI status, linked to runs.
- **Accept when:** webhook tests cover a valid signature, an invalid signature, and a replayed delivery.

**Phase 3: Worker MVP, security review**
- A BullMQ queue. A worker that runs a `security_review` job in a sandbox (section 5) and stores the findings.
- Stream events (`stage_changed`, `log`, `finding`, `job_finished`) to the API, and from the API to the browser over SSE (authenticated, scoped to runs the user can see).
- Enforce per-job limits: maximum turns, maximum cost, and a time limit.
- **Accept when:** one click on a connected repo gives findings stored in the database; a test runs the worker against a fixture repo with the `AgentRunner` mocked (a fake runner that replays recorded stream-json output).

**Phase 4: Dashboard UI**
- Pages: Repositories, Runs, Run detail (React Flow pipeline + live log + findings), Findings (filter by severity and status), Audit log (admins only).
- Finding text and the live log are untrusted model output: plain text only, no markdown, raw HTML or automatic links (see `docs/plans/phase-3.md`).
- Finding cards with Fix it / Explain / Ignore buttons. Buttons are disabled for roles that aren't allowed to use them, and the API enforces the same rule.
- **Accept when:** Playwright e2e covers login → run a review → see cards → Explain → Ignore with a reason.

**Phase 5: Fix flow with approval gates**
- Fix it → `plan_fix` → the plan is shown in the UI → an approver approves → `implement_fix` → a draft PR, linked and shown with its CI status.
- An approver can't approve a run they started themselves (separation of duties, configurable).
- **Accept when:** e2e covers the full flow with the GitHub API mocked, including rejecting a plan.

**Phase 6: DevOps view**
- Show GitHub deployments and environment status for staging and production.
- The "Approve production" button links to GitHub's environment approval page. **Do not build a separate deploy mechanism.**
- **Accept when:** deployment webhooks update the pipeline diagram.

**Phase 7: Hardening**
- Cost dashboard (tokens and cost per run, per repo and per day), with daily budget caps that block new jobs when exceeded.
- Rate limits on job creation. OpenTelemetry traces and structured logs. Health and readiness endpoints.
- A load test for SSE with 100 concurrent viewers.
- **Accept when:** a full security-audit skill run on this repo has no open HIGH or CRITICAL findings.

## 5. Security requirements (non-negotiable)

This app runs an AI agent that writes code and has GitHub access, so treat it as a high-risk system.

**Threat model, briefly:** the main risks are (1) **prompt injection** through repo files, issue text, PR comments or dependency code, which could make the agent misuse its tools; (2) theft of the Anthropic API key or GitHub tokens; (3) a user starting actions their role doesn't allow; (4) runaway cost.

1. **Sandbox per job:**
   - A fresh container per job, running as a non-root user, with a read-only root filesystem plus a writable work directory.
   - CPU, memory and PID limits, and a hard time limit.
   - The container is destroyed after the job.
   - The worker must **not** mount the host Docker socket. Use a hardened sandbox runtime (gVisor/runsc, Sysbox, or Firecracker) or a dedicated sandbox host. The planner proposes the design in Phase 3, and a human must approve it.
2. **Network egress allowlist.** The sandbox reaches only the model gateway, the gateway reaches only `api.anthropic.com`, and the worker reaches only `api.github.com`, `codeload.github.com` (where GitHub's tarball endpoint redirects) and our own services. Block everything else. If the pinned Claude CLI needs another Anthropic host, add it only after checking it in Phase 3 and recording why. A later job type that needs `github.com` or the package registries adds them for that job type only, with approval.
3. **No production secrets in the sandbox** (stricter since 2026-12-16; design in `docs/plans/phase-3.md`):
   - the Anthropic API key (`ANTHROPIC_API_KEY`) stays in the model gateway; the worker and the sandbox never get it
   - the GitHub installation token, scoped to one repository, valid for at most 1 hour and minted per job, stays in the worker
   - the sandbox gets only a per-job gateway credential
4. **GitHub App least privilege:**
   - Contents: read and write (push branches only)
   - Pull requests: read and write
   - Checks and Actions: read
   - Deployments: read (for `deployment_status` webhooks; approved 2026-12-15)
   - Issues: read and write
   - Metadata: read
   - No administration, workflows or secrets permissions.

   Branch protection on `main` stops the agent from merging. The worker code must also never call merge.
5. **The agent's power is limited by our guardrails.** Permissions and hooks come only from our agent kit and the runner's flags. The target repo's `.claude/` folder, `CLAUDE.md` and `.mcp.json` are never loaded. The agent never uses `--dangerously-skip-permissions` or a `bypassPermissions` permission mode, and every run passes an explicit `--allowedTools` list.
6. **Treat untrusted input as data.** Repo content, issue and PR text, and agent output are untrusted.
   - Agent output is rendered as escaped text or sanitized markdown, never `dangerouslySetInnerHTML`.
   - Agent output can't approve anything or change roles.
   - Approvals are always a human action, checked on the server.
7. **Auth and sessions:**
   - argon2id password hashes
   - httpOnly + Secure + SameSite=Strict cookies
   - CSRF protection on state-changing routes, by requiring JSON plus an `Origin` check
   - rate limits on login
   - every SSE stream is authorized per run
8. **Webhooks:** HMAC signatures verified with a timing-safe comparison, replay protection, and a maximum body size.
9. **Secrets:**
   - Secrets come from environment variables only.
   - Add every variable to `.env.example`.
   - Encrypt stored tokens with AES-256-GCM.
   - Never log secrets, tokens or full prompts that contain repo secrets.
10. **Audit everything:** every button click, approval, job start and finish, and agent push goes into the append-only `AuditLog`.
11. **Cost controls:** maximum turns and maximum cost per job, daily budget per repo, and a limit on concurrent jobs.

## 6. DevOps requirements

- CI must be green before merge: lint, typecheck, test and build for every app (Turborepo, pnpm cache).
- The security workflow must be green: gitleaks, semgrep, trivy, `pnpm audit`, and the Claude security review.
- Docker images:
  - multi-stage builds
  - pinned base images
  - a non-root user
  - a `HEALTHCHECK`
  - an SBOM and provenance
  - scanned with trivy before deploy
- Deploys:
  - `web` deploys through Vercel.
  - `api` and `worker` deploy through `deploy.yml`: tag → GHCR → staging (automatic) → production (needs a GitHub Environment reviewer).
- Prisma migrations run as a separate, explicit deploy step (the `migrate` service run by `deploy/deploy.sh`), never automatically at app start. Every migration must be backward compatible (expand, then contract) so a rollback is safe.
- Observability: structured JSON logs, OpenTelemetry traces, `/health` and `/ready` endpoints.

## 7. Working rules for Claude

- Follow `CLAUDE.md` and the `feature-workflow` skill for every phase.
- **Stop and ask** before:
  - adding a dependency that isn't in this document
  - changing the data model in a way that drops data
  - changing GitHub App permissions
  - touching deploy files
- When a requirement here conflicts with what you find, ask. Don't choose silently.
- Keep each PR focused on one phase. If a phase is too big, propose splitting it.
