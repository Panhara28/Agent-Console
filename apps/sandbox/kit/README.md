# Agent kit

What the agent gets in the sandbox image, and nothing else: a connected repository's own Claude Code configuration is never loaded (docs/plans/phase-3.md, "Only our configuration").

| File                    | Use                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------- |
| `system-prompt.md`      | `--append-system-prompt-file`: the repository is data                                  |
| `security-review.md`    | The task for a `security_review` job. Its output format is `ReviewResultSchema`        |
| `explain-finding.md`    | The task for an `explain_finding` job. Its output format is `ExplanationResultSchema`  |
| `plan-fix.md`           | The task for a `plan_fix` job. Its output format is `FixPlanResultSchema`              |
| `implement-fix.md`      | The task for an `implement_fix` job. Its output format is `ImplementResultSchema`      |
| `agents.json`           | `--agents`: our read-only reviewer, adapted from `.claude/agents/security-reviewer.md` |
| `managed-settings.json` | `/etc/claude-code/managed-settings.json`: a second barrier, whatever the flags say     |
| `cli/`                  | The pinned CLI, installed with `npm ci` so every package is checked against its hash   |

The runner (3e-3) builds the CLI's arguments from these files. Images and PDFs are kept from `Read`, because the gateway refuses image and document blocks: one such file would otherwise stop the review. The isolation tests in 3e-3 check that the managed settings load.

To change the CLI version: edit `cli/package.json`, run `npm install --package-lock-only --ignore-scripts` in `cli/`, and record the CLI's requests against the gateway again (`apps/gateway/src/recorded-request.ts`).
