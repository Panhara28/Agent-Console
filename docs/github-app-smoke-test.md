# GitHub App smoke test

A human runs this with a real GitHub App and a **throwaway** repository before Phase 2b merges. The automated tests use recorded payloads; this checks what they can't: the App's real permissions, GitHub's real signatures and the events it really sends.

Never use a repository with real code, and never use production's App, secret or database.

## 1. Expose a local API

1. Start MySQL and Redis, and apply the migrations to your local database (README, "API e2e tests locally").
2. Start a tunnel to port 4000 with a tool your team already trusts. GitHub needs an `https://` URL. The tunnel makes your local API public, so stop it when you're done.

## 2. Create the App

GitHub, Settings, Developer settings, GitHub Apps, New GitHub App:

| Setting                                                | Value                                                                 |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| Name                                                   | something clearly temporary, such as `agent-console-smoke-<initials>` |
| Callback URL, setup URL, device flow, OAuth on install | leave empty or off                                                    |
| Webhook URL                                            | `https://<tunnel host>/webhooks/github`                               |
| Webhook secret                                         | a new value from `openssl rand -hex 32`                               |
| SSL verification                                       | enabled                                                               |
| Webhook active                                         | on (in production, only after the grants are re-run)                  |
| Where can it be installed                              | only on this account                                                  |

Repository permissions, exactly these (BUILD_PROMPT.md section 5.4), everything else "No access":

| Permission    | Access         |
| ------------- | -------------- |
| Actions       | Read           |
| Checks        | Read           |
| Contents      | Read and write |
| Deployments   | Read           |
| Issues        | Read and write |
| Metadata      | Read           |
| Pull requests | Read and write |

Subscribe to: **Check suite**, **Deployment status**, **Pull request**, **Workflow run**.

For 2b, also generate a private key. Keep the downloaded file outside the repository.

## 3. Start the API

Set `GITHUB_WEBHOOK_SECRET` in your shell without saving it in the history (`read -rs GITHUB_WEBHOOK_SECRET && export GITHUB_WEBHOOK_SECRET`), plus the usual `DATABASE_URL`, `REDIS_URL` and `WEB_ORIGIN`. For 2b, also set `GITHUB_APP_ID`, `GITHUB_APP_SLUG` and `GITHUB_APP_PRIVATE_KEY_BASE64`. Then:

```bash
pnpm build && pnpm --filter api start
```

For the private key, with `KEY_FILE` set to the downloaded file: `export GITHUB_APP_PRIVATE_KEY_BASE64="$(base64 < "$KEY_FILE" | tr -d '\n')"`.

In a second shell, sign in as an admin (create one with `admin:create`, see the README). `call` sends the headers the API requires, so `WEB_ORIGIN` must be `http://localhost:3000` here:

```bash
API=http://localhost:4000
JAR=$(mktemp)
call() { curl -sS -b "$JAR" -c "$JAR" -H 'Origin: http://localhost:3000' -H 'Content-Type: application/json' -w '\n%{http_code}\n' "$@"; }
read -r EMAIL
read -rs PASSWORD
printf '{"email":"%s","password":"%s"}' "$EMAIL" "$PASSWORD" | call "$API/auth/login" -d @-
unset PASSWORD

call "$API/repositories" -d '{"owner":"<owner>","name":"<repo>"}'   # connect
call "$API/repositories"                                            # list, with the ids
call "$API/repositories/<id>/pull-requests"                         # PRs with ciStatus
call "$API/repositories/<id>/disable" -d '{}'                       # disable
```

## 4. Connect the throwaway repository

1. Create a private repository with a README and a small GitHub Actions workflow that runs on `pull_request`. For the deployment check, give one job an `environment: smoke`.
2. 2b: before installing the App, call `POST /repositories` as an admin. Expect **404** with the install link.
3. Install the App on that repository only, then call `POST /repositories` again. Expect **2xx**. This step is required before merging: only real GitHub can prove that its token answer lists the repository, which the API insists on. If it answers 502 and the log says `mismatch`, stop and report it.
4. 2b, least privilege: give the App one extra permission (for example Administration: read), accept it on the installation, and connect again. Expect **409**. Remove it, accept, and connect again. Expect **2xx**.

5. Rename the repository on GitHub and connect it under its **old** name. Expect **404** saying it was renamed or moved. Connect it under the new name: **200**, with the same `id`.

## 5. Check the events

After each action, look at the App's settings, Advanced, Recent Deliveries. Every delivery must show **200**.

| #   | Do this                                                                                                 | Expect                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Create the App                                                                                          | `ping`: 200 `ignored`                                                                                                                                                                                                                                                                                              |
| 2   | Open a pull request                                                                                     | `pull_request` `opened`: `processed`; one `PullRequest` row, `open`, with the right branch and SHA                                                                                                                                                                                                                 |
| 3   | Wait for the workflow                                                                                   | `workflow_run` events: `processed`; one `CiCheck` row ending `completed`, and the pull request list shows `ciStatus` going from `pending` to `success`. No second row for Actions from `check_suite` (it answers `ignored`)                                                                                        |
| 4   | Re-run the workflow                                                                                     | the same `CiCheck` row, with `runAttempt` 2                                                                                                                                                                                                                                                                        |
| 5   | The job with `environment: smoke` runs                                                                  | `deployment_status`: `processed`; one `Deployment` row with the latest state                                                                                                                                                                                                                                       |
| 6   | Convert the PR to draft and back, push a commit, then merge it                                          | `draft`, `headSha` and finally `merged` follow                                                                                                                                                                                                                                                                     |
| 7   | Redeliver any `processed` delivery                                                                      | `duplicate`, and no row changes                                                                                                                                                                                                                                                                                    |
| 8   | Open a PR from a fork (a second account), if you can                                                    | `headRepoGithubId` differs from the repository's `githubRepoId`                                                                                                                                                                                                                                                    |
| 9   | Change the secret in the App only. Push a commit, then redeliver one older delivery. Restore the secret | The new event gets **401** and stores nothing. **Write down what the redelivery gets:** 401 means GitHub signs redeliveries with the current secret; `duplicate` or `ignored` means it resends the old signature, and "Changing the secret" in `docs/deploy-notes.md` must then say that redelivering doesn't help |
| 10  | 2b: `POST /repositories/:id/disable`, then push a commit                                                | `ignored`, no row changes                                                                                                                                                                                                                                                                                          |

Then check:

- `GET /audit-logs` as an admin shows one `github.webhook_processed` row per `processed` delivery, and none for the others.
- `GET /audit-logs` also shows `repository.connected` for each connect that changed something, and one `repository.disabled`.
- The API's output contains no webhook secret, signature, payload, private key or token.

## 6. Clean up

1. Delete the App (this also invalidates its private key), the throwaway repository and the downloaded key file.
2. Stop the tunnel, `rm -f "$JAR"`, `unset` the variables and close the shell.
3. Write the result of each numbered check in the 2b pull request. If a real payload is refused with 400, attach the field name that failed, never the payload.
