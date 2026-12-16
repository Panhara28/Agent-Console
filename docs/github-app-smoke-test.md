# GitHub App smoke test

A human runs this with a real GitHub App and a **throwaway** repository before Phase 2b merges. The automated tests use recorded payloads; this checks what they can't: the App's real permissions, GitHub's real signatures and the events it really sends.

Never use a repository with real code, and never use production's App, secret or database.

## How to use the commands

- They work in zsh and bash. Run everything from the repository root, and paste **one block at a time**: a `read` line waits for you to type or paste a value and press Enter.
- Replace every `<placeholder>`. Secrets are always typed into `read -rs`, so they are neither shown nor saved in the shell history. Never write one into a command or into this file.
- Two terminals: **terminal 1** runs the API, **terminal 2** makes the requests and reads the database.
- `change-me` is the local default password in `docker-compose.dev.yml`, not a secret.

## 1. Prepare the database and expose the API

**Terminal 1.** Start MySQL and Redis on ports that don't collide with other local servers:

```bash
export MYSQL_HOST_PORT=3317 REDIS_HOST_PORT=6380
docker compose -f docker-compose.dev.yml up -d --wait
```

Create a database only for this test, then apply the migrations to it:

```bash
docker compose -f docker-compose.dev.yml exec -T -e MYSQL_PWD=change-me mysql mysql -uroot -e 'CREATE DATABASE IF NOT EXISTS agent_console_smoke'
export DATABASE_URL='mysql://root:change-me@127.0.0.1:3317/agent_console_smoke'
export REDIS_URL='redis://:change-me@127.0.0.1:6380'
pnpm install --frozen-lockfile
pnpm --filter api prisma migrate dev
pnpm build
```

Start a tunnel to port 4000, in its own window, with a tool your team already trusts. GitHub needs an `https://` URL. The tunnel makes your local API public, so stop it when you're done. Some free tunnels change their address while they run. If yours does, update the App's webhook URL and redeliver what was missed.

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

Also generate a private key. Keep the downloaded file outside the repository.

## 3. Start the API and sign in

**Terminal 1**, the same shell as in section 1. Paste the webhook secret you gave the App:

```bash
read -rs GITHUB_WEBHOOK_SECRET
```

Then the App's settings. The slug is the name in the App's `https://github.com/apps/<slug>` URL:

```bash
export GITHUB_WEBHOOK_SECRET
export GITHUB_APP_ID='<App ID>'
export GITHUB_APP_SLUG='<App slug>'
KEY_FILE='<path to the downloaded private key file>'
export GITHUB_APP_PRIVATE_KEY_BASE64="$(base64 < "$KEY_FILE" | tr -d '\n')"
export WEB_ORIGIN='http://localhost:3000'
export API_PORT=4000
pnpm --filter api start
```

Wait for `API listening on port 4000`. From outside, `https://<tunnel host>/health` should now answer too.

**Terminal 2.** Choose a password of 12 or more letters and digits, and create a local admin:

```bash
read -rs ADMIN_PASSWORD
```

```bash
export ADMIN_PASSWORD
export ADMIN_EMAIL='smoke-admin@example.test'
export DATABASE_URL='mysql://root:change-me@127.0.0.1:3317/agent_console_smoke'
pnpm --filter api admin:create
```

Sign in. `call` keeps the session in a cookie jar and sends the `Origin` and `Content-Type` headers the CSRF check needs; it prints the answer, then the status code:

```bash
API='http://localhost:4000'
JAR="$(mktemp)"
call() { curl -sS -b "$JAR" -c "$JAR" -H 'Origin: http://localhost:3000' -H 'Content-Type: application/json' -w '\n%{http_code}\n' "$@"; }
printf '{"email":"%s","password":"%s"}' "$ADMIN_EMAIL" "$ADMIN_PASSWORD" | call "$API/auth/login" -d @-
unset ADMIN_PASSWORD
```

Expect **200** with `"role":"admin"`. Access lasts 15 minutes. On a **401** later, renew it (expect **204**):

```bash
call "$API/auth/refresh" -d '{}'
```

`sql` runs one query in a session that MySQL keeps read-only:

```bash
sql() { docker compose -f docker-compose.dev.yml exec -T -e MYSQL_PWD=change-me mysql mysql -uroot --table --init-command='SET SESSION TRANSACTION READ ONLY' agent_console_smoke -e "$1"; }
```

### Requests

Connect a repository (section 4):

```bash
OWNER='<owner>'
REPO='<repository>'
call "$API/repositories" -d "{\"owner\":\"$OWNER\",\"name\":\"$REPO\"}"
```

Copy the `id` from the answer, then list the repositories and the pull requests with their `ciStatus`:

```bash
ID='<id from the answer>'
call "$API/repositories"
call "$API/repositories/$ID/pull-requests"
```

Disable it (check 10 only). Connecting again turns it back on:

```bash
call "$API/repositories/$ID/disable" -d '{}'
```

### Queries

Every query is read-only and shows the newest rows first.

Repository (section 4 and check 10):

```bash
sql "SELECT id, owner, name, defaultBranch, githubRepoId, installationId, disabledAt FROM Repository ORDER BY id DESC LIMIT 20"
```

PullRequest (checks 2, 6, 8 and 10). `fromFork` is 1 for a pull request from a fork:

```bash
sql "SELECT p.number, p.state, p.draft, p.headRef, p.headSha, p.baseRef, NOT (p.headRepoGithubId <=> r.githubRepoId) AS fromFork, p.githubUpdatedAt FROM PullRequest p JOIN Repository r ON r.id = p.repositoryId ORDER BY p.id DESC LIMIT 20"
```

CiCheck (checks 3, 4 and 10):

```bash
sql "SELECT source, name, event, status, conclusion, runAttempt, headSha, externalId FROM CiCheck ORDER BY id DESC LIMIT 20"
```

Deployment (check 5):

```bash
sql "SELECT environment, state, ref, sha, githubDeploymentId, statusAt FROM Deployment ORDER BY id DESC LIMIT 20"
```

AuditLog (all checks):

```bash
sql "SELECT id, createdAt, actorType, action, targetId, metadata FROM AuditLog WHERE action LIKE 'repository.%' OR action LIKE 'github.%' ORDER BY id DESC LIMIT 20"
```

Processed deliveries and their audit rows (check 7). The two numbers always match, and a redelivery changes neither:

```bash
sql "SELECT (SELECT COUNT(*) FROM WebhookDelivery) AS deliveries, (SELECT COUNT(*) FROM AuditLog WHERE action = 'github.webhook_processed') AS auditRows"
```

## 4. Connect the throwaway repository

1. Create a private repository with a README and a small GitHub Actions workflow that runs on `pull_request`. For the deployment check, give one job an `environment: smoke`.
2. Before installing the App, connect the repository ("Requests" above). Expect **404** with the install link.
3. Install the App on that repository only, then connect again. Expect **200**, and one row from the Repository query. This step is required before merging: only real GitHub can prove that its token answer lists the repository, which the API insists on. If it answers 502 and the log says `mismatch`, stop and report it.
4. Least privilege: give the App one extra permission (for example Administration: read), accept it on the installation, and connect again. Expect **409**. Remove it, accept, and connect again. Expect **200**.
5. Rename the repository on GitHub and connect it under its **old** name. Expect **404** with `github_app_not_installed` and a message that mentions renaming: GitHub answers the App 404 for an old name, not a redirect. Connect it under the new name: **200**, with the same `id`.

## 5. Check the events

After each action, look at the App's settings, Advanced, Recent Deliveries. Every delivery must show **200**, except in check 9. Then run the query for that check (section 3, "Queries").

| #   | Do this                                                                                                  | Expect                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Create the App. Its first delivery fails if the API wasn't running yet: start the API, then redeliver it | `ping`: 200 `ignored`                                                                                                                                                                                                                                                                                              |
| 2   | Open a pull request                                                                                      | `pull_request` `opened`: `processed`; one `PullRequest` row, `open`, with the right branch and SHA                                                                                                                                                                                                                 |
| 3   | Wait for the workflow                                                                                    | `workflow_run` events: `processed`; one `CiCheck` row ending `completed`, and the pull request list shows `ciStatus` going from `pending` to `success`. No second row for Actions from `check_suite` (it answers `ignored`)                                                                                        |
| 4   | Re-run the workflow                                                                                      | the same `CiCheck` row, with `runAttempt` 2                                                                                                                                                                                                                                                                        |
| 5   | The job with `environment: smoke` runs                                                                   | `deployment_status`: `processed`; one `Deployment` row with the latest state                                                                                                                                                                                                                                       |
| 6   | Convert the PR to draft and back, push a commit, then merge it                                           | `draft`, `headSha` and finally `merged` follow                                                                                                                                                                                                                                                                     |
| 7   | Redeliver any `processed` delivery                                                                       | `duplicate`, and no row changes                                                                                                                                                                                                                                                                                    |
| 8   | Open a PR from a fork (a second account), if you can                                                     | `fromFork` is 1                                                                                                                                                                                                                                                                                                    |
| 9   | Change the secret in the App only. Push a commit, then redeliver one older delivery. Restore the secret  | The new event gets **401** and stores nothing. **Write down what the redelivery gets:** 401 means GitHub signs redeliveries with the current secret; `duplicate` or `ignored` means it resends the old signature, and "Changing the secret" in `docs/deploy-notes.md` must then say that redelivering doesn't help |
| 10  | Disable the repository (section 3), then push a commit                                                   | `ignored`, no row changes                                                                                                                                                                                                                                                                                          |

Then check:

- The AuditLog query shows one `github.webhook_processed` row per `processed` delivery, and none for the others.
- It also shows `repository.connected` for each connect that changed something, and one `repository.disabled`.
- The API's output contains no webhook secret, signature, payload, private key or token.

## 6. Clean up

1. Delete the App (this also invalidates its private key), the throwaway repository and the downloaded key file.
2. Stop the tunnel and the API (Ctrl+C), run `rm -f "$JAR"` in terminal 2, then close both terminals, which forgets the secrets. The `agent_console_smoke` database holds no secrets; delete it with your own MySQL client when you no longer need it.
3. Write the result of each numbered check in the 2b pull request. If a real payload is refused with 400, attach the field name that failed, never the payload.
