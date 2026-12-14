---
name: release
description: Prepare a versioned release (changelog, version bump, tag PR). Use when asked to cut, prepare, or tag a release. Does not deploy.
---

# Release SOP

Claude prepares the release. A human approves the deploy in GitHub Actions.

1. **Check state:** run `git switch main && git pull --ff-only`, and confirm CI is green on `main` with `gh run list --branch main --limit 5`.
2. **Pick the version** using SemVer, based on the commits since the last tag (`git log $(git describe --tags --abbrev=0)..HEAD --oneline`):
   - a breaking change (`!` or `BREAKING CHANGE`) means a **major** bump
   - any `feat:` commit means a **minor** bump
   - otherwise, a **patch** bump
   Tell the user the proposed version and the reason.
3. **Branch:** `git switch -c release/vX.Y.Z`
4. **Changelog:** add a section to `CHANGELOG.md` grouped by Added, Changed, Fixed, and Security, written for users rather than as a raw commit list.
5. **Bump versions** wherever they are defined: every `package.json` in the monorepo (root, apps and packages), and image tags in `deploy/docker-compose.yml` if they are pinned.
6. **Verify:** run the **test-runner** subagent, then the **security-reviewer** subagent on the full diff since the last tag.
7. **Open the PR:** `gh pr create --title "release: vX.Y.Z" --body-file <notes>`
8. **After a human merges it,** if asked, create the tag:
   `git switch main && git pull --ff-only && git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`
   Pushing the tag starts `deploy.yml`. Staging deploys automatically, and production waits for human approval.
