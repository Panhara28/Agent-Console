# Engineering SOP for Claude: Agent Console

This file is loaded automatically at the start of every Claude Code session.
The product spec is in `BUILD_PROMPT.md`. Detailed procedures live in `.claude/skills/`.

## Project

- **Monorepo:** pnpm workspaces + Turborepo, all TypeScript
  - `apps/web`: Next.js (App Router), shadcn/ui, TanStack Query, React Flow. Hosted on Vercel.
  - `apps/api`: NestJS, Prisma, MySQL 8, BullMQ, Redis, SSE. Hosted on a VPS with Docker Compose.
  - `apps/worker`: job runner that calls an `AgentRunner` interface. The first implementation spawns the Claude Code CLI (`claude -p`) with an Anthropic API key held only by the model gateway, never by the worker or the sandbox; an Agent SDK runner is a later option. The reviewed repo's own Claude Code configuration is never loaded. One sandbox container per job, on a separate sandbox VM.
  - `packages/shared`: zod schemas and types shared by all apps
- **Git and CI:** GitHub + GitHub Actions

## Golden rules (never break these)

1. Never commit or print secrets. Never read `.env*` (except `.env.example`), `*.pem`, `*.key`, or `secrets/`.
2. Never push directly to `main`. All work goes through a branch and a pull request.
3. Never deploy, run `prisma migrate deploy` against a remote database, or touch servers. Humans do that through GitHub Actions.
4. Never disable tests, linters, security checks, or hooks to make something pass.
5. Never add a dependency that isn't in `BUILD_PROMPT.md` without asking first.
6. The agent worker must never use `--dangerously-skip-permissions` or `bypassPermissions`, must always pass an explicit `--allowedTools` list, must never call a GitHub merge API, and must never receive production secrets.
7. If a requirement is unclear or a change is risky, stop and ask before coding.
8. When the "Claude security review" check fails on a HIGH or CRITICAL finding or a BLOCK verdict, read the report, then fix the problem or explain the false positive in a new commit. Never just re-run the check.
9. Never approve workflow runs on fork PRs.

## Standard workflow (summary)

Follow the `feature-workflow` skill:

1. **Understand**: restate the task and its acceptance criteria.
2. **Plan**: use the `planner` subagent, and wait for approval if the plan adds dependencies, changes the schema, changes GitHub App permissions, or touches infrastructure.
3. **Branch**: `feat/<phase-or-ticket>-<short-name>`, `fix/...`, or `chore/...`.
4. **Implement**: make small commits, and write tests with the code.
5. **Verify**: run the `test-runner` subagent.
6. **Security review**: run the `security-reviewer` subagent, and fix every HIGH or CRITICAL finding.
7. **PR**: fill in the template, including the test report and the security verdict.

## Definition of Done

- [ ] Acceptance criteria for the phase or ticket are met
- [ ] Tests added or updated, and all tests pass
- [ ] `pnpm lint`, `pnpm typecheck`, and `pnpm build` are clean
- [ ] Security review done, with no open HIGH or CRITICAL findings
- [ ] `.env.example`, README and docs updated if anything changed
- [ ] No secrets, `console.log` debugging, or commented-out code

## Commands (run from the repo root)

- Install: `pnpm install --frozen-lockfile`
- Everything: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` (through Turborepo)
- One app: `pnpm --filter api test`, `pnpm --filter web test`, `pnpm --filter worker test`
- API e2e tests: `pnpm --filter api test:e2e`
- Web e2e tests: `pnpm --filter web test:e2e` (Playwright)
- Database (local only): `pnpm --filter api prisma migrate dev`, `pnpm --filter api prisma generate`
- Local services: `docker compose -f docker-compose.dev.yml up -d` (MySQL + Redis)

## Code conventions

- **Commits:** Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, `ci:`)
- **TypeScript:** `strict` mode. No `any` without a comment explaining why. Validate every external input with zod (in the API, use `ZodValidationPipe` with a `.strict()` schema from `packages/shared`, so unknown fields are rejected).
- **Shared contracts:** job payloads, findings and SSE events are defined once, in `packages/shared`.
- **NestJS:** deny by default. Every route needs an explicit role rule. Every state-changing endpoint writes to the audit log.
- **Prisma:** no `$queryRawUnsafe` or `$executeRawUnsafe`. Use explicit `select` for user data, and never return password hashes or tokens.
- **Next.js:** never render agent or repo output with `dangerouslySetInnerHTML`. Use sanitized markdown only. No secrets in client components or in `NEXT_PUBLIC_*` variables.
- **Worker:** treat all repo content, issue text and agent output as untrusted. Enforce max turns, a cost cap and a time limit on every job. Spawn `claude` without a shell (arguments as an array), with `--output-format stream-json`, `--max-turns` and `--allowedTools`, and validate every stream event with zod.

## Security baseline

- OWASP Top 10, plus the agent-specific rules in section 5 of `BUILD_PROMPT.md`: sandboxing, an egress allowlist, least-privilege GitHub App permissions, and prompt-injection defenses.
- Docker images run as a non-root user, use pinned base images, and include a healthcheck.
- Pin third-party GitHub Actions to a commit SHA.
