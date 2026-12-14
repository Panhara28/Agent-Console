---
name: feature-workflow
description: Standard operating procedure for implementing a feature or bug fix end to end, from ticket to pull request. Use whenever asked to build, add, change, or fix functionality.
---

# Feature / bug-fix SOP

Follow these steps in order. Don't skip a step; if one can't be done, say why.

## 1. Understand
- Restate the task in 2–3 sentences, with a numbered list of acceptance criteria.
- If anything is ambiguous, ask before continuing.

## 2. Plan
- For anything beyond a small edit, delegate to the **planner** subagent.
- Show the plan to the user and wait for approval if it includes new dependencies, schema or migration changes, public API changes, or infrastructure changes.

## 3. Branch
```bash
git switch main && git pull --ff-only
git switch -c feat/<ticket>-<short-name>   # or fix/..., chore/...
```

## 4. Implement
- Delegate to the **developer** subagent with the approved plan, or implement it directly for small changes.
- Commit after each logical step with a Conventional Commit message.

## 5. Verify
- Delegate to the **test-runner** subagent.
- Fix every failure and re-run until all checks pass. Never skip, delete, or weaken a test to make it pass.

## 6. Security review
- Delegate to the **security-reviewer** subagent.
- If the verdict is BLOCK, fix the findings, then re-run steps 5 and 6.

## 7. Open the PR
```bash
git push -u origin HEAD
gh pr create --fill --draft
```
Then edit the PR body to match `.github/pull_request_template.md`. Include:
- a summary and the ticket link
- the test report table from step 5
- the security review verdict and table from step 6
- any manual steps (new env vars, migrations)

## 8. Hand off
Report the PR link and anything that still needs a human decision. Never merge your own PR.
