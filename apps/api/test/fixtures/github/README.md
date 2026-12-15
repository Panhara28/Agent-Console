# GitHub webhook fixtures

Real example payloads captured by GitHub's own SDK project, copied unchanged from
[octokit/webhooks](https://github.com/octokit/webhooks/tree/aa80c24a3f55354465b8b1438d33dd5602956d0d/payload-examples/api.github.com)
at commit `aa80c24` (MIT License, Copyright (c) 2019 Octokit contributors).

| File                                        | Source                                             |
| ------------------------------------------- | -------------------------------------------------- |
| `pull_request.opened.json`                  | `pull_request/opened.payload.json`                 |
| `pull_request.closed.json`                  | `pull_request/closed.payload.json`                 |
| `pull_request.synchronize.json`             | `pull_request/synchronize.payload.json`            |
| `check_suite.completed.json`                | `check_suite/completed.payload.json`               |
| `check_suite.completed.github-actions.json` | `check_suite/completed.1.payload.json`             |
| `workflow_run.requested.json`               | `workflow_run/requested.payload.json`              |
| `workflow_run.completed.json`               | `workflow_run/completed.payload.json`              |
| `deployment_status.created.json`            | `deployment_status/with-installation.payload.json` |
| `ping.json`                                 | `ping/with-app_id.payload.json`                    |

Don't edit them. Tests change a copy in memory (`test/github-webhooks.ts`): they set the repository
and installation ids to a connected repository's, and build variations such as a merged PR.
