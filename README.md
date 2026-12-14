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

| Path              | What it is                               |
| ----------------- | ---------------------------------------- |
| `apps/web`        | Next.js (App Router) dashboard           |
| `apps/api`        | NestJS API, Prisma (MySQL)               |
| `apps/worker`     | Agent job runner (ES module)             |
| `packages/shared` | zod schemas and types shared by all apps |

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
| `pnpm format`                                                            | Formats the repo with Prettier                                                                         |

Health endpoints: api `GET http://localhost:4000/health`, worker `GET http://localhost:4100/health`.

### API e2e tests locally

The e2e tests write to a real database and refuse any database whose name doesn't end in `_test`.

1. `docker compose -f docker-compose.dev.yml up -d` creates `agent_console_test` on a new volume. On an existing volume, create it once as root: `CREATE DATABASE agent_console_test;`
2. Use the root user for the test database: the privilege test creates a temporary restricted user, and `migrate dev` needs to create a shadow database.

   ```bash
   export DATABASE_URL="mysql://root:change-me@127.0.0.1:3306/agent_console_test"
   pnpm --filter api prisma migrate dev     # applies migrations to the test database
   pnpm --filter api test:e2e
   ```

### API access rules

- Every route declares `@Public()`, `@Authenticated()` or `@Roles(...)`. A route with no rule is refused (deny by default), and a unit test fails the build if one exists. Roles have no hierarchy; operator routes use `OPERATOR_ROLES` (operator, approver, admin).
- Every state-changing route has `@Audited(action)` and writes an `AuditLog` row with `AuditService.record`, inside the same transaction as the change.
- POST, PUT, PATCH and DELETE requests must send `Content-Type: application/json` and an `Origin` listed in `WEB_ORIGIN`.
- `AuditLog` is append-only: the runtime database user can only INSERT and SELECT on it. See `docs/deploy-notes.md`.

### Dependency policy

`pnpm-workspace.yaml` refuses package versions published less than 7 days ago (`minimumReleaseAge`), trust downgrades on recent versions (`trustPolicy`), and transitive dependencies from outside the registry (`blockExoticSubdeps`). If `pnpm add` fails with `ERR_PNPM_NO_MATURE_MATCHING_VERSION`, pick an older version rather than weakening the setting. For an urgent security patch that is less than 7 days old, add only that package to `minimumReleaseAgeExclude`, with a comment and a reviewer's approval in the PR.
