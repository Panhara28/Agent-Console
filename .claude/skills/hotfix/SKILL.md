---
name: hotfix
description: Emergency fix procedure for a production bug or incident. Use when asked for a hotfix, urgent fix, or production incident fix.
---

# Hotfix SOP

Speed matters, but the guardrails stay on. A hotfix still needs tests, a security review, and human approval to deploy.

1. **Capture:** symptom, impact, start time, and the error or log lines the user provided. Don't access production yourself.
2. **Find the cause:** reproduce it with a failing test if possible. Identify the smallest safe change.
3. **Branch from the released tag,** not `main`, if `main` contains unreleased work:
   `git switch -c hotfix/<short-name> vX.Y.Z`
4. **Fix** with the minimal change, plus a regression test that fails before the fix and passes after it.
5. **Verify:** run the **test-runner** subagent, then the **security-reviewer** subagent, scoped to the hotfix diff.
6. **Open the PR** titled `fix: <issue> (hotfix)`. In the body, include the cause, the fix, the risk, and a rollback plan (the previous image tag).
7. **Follow up:** remind the user to merge or cherry-pick the fix back into `main`, and offer to draft a short postmortem (timeline, root cause, fix, prevention items).
