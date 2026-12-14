# Agent Console starter

The build prompt plus the SOP, security review and DevOps setup for **Agent Console**, a web app where you run Claude development agents with buttons instead of chat.

## What's here

| File | Purpose |
|---|---|
| `BUILD_PROMPT.md` | The full spec and phased plan that Claude builds from: stack, architecture, data model, 8 phases with acceptance criteria, security and DevOps requirements |
| `CLAUDE.md` | The SOP, adjusted for this pnpm + Turborepo monorepo (Next.js, NestJS, Agent SDK worker) |
| `.claude/agents/` | planner, developer, test-runner, security-reviewer (with AI-agent and GitHub App checks added), devops-engineer |
| `.claude/skills/` | feature-workflow, security-audit, release, hotfix |
| `.claude/hooks/` + `settings.json` | Guardrails: pnpm commands allowed, `prisma migrate deploy` / `reset` blocked, secrets and deploy files protected |
| `.github/workflows/` | CI (lint, typecheck, test, build, API e2e with MySQL and Redis, Playwright), Security, `@claude`, Claude code review, Deploy (api and worker go to the VPS; web goes to Vercel) |
| `deploy/` | Production compose file (api, worker, MySQL, Redis, plus a one-off migrate job), `deploy.sh` with migrations and auto-rollback |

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
