# Running agent jobs locally (runc, trusted repositories only)

> **runc mode is for trusted repositories only.** On your Mac the sandbox runs with Docker's
> default runtime, `runc`, not gVisor. runc shares the kernel of Docker Desktop's VM with every
> other container there, so it is no isolation boundary against a hostile repository. Review only
> repositories you wrote or fully trust, such as your own test repository. Never point a local
> setup at a stranger's repository, a fork, or a pull request from outside.

Production refuses anything but `runsc` (gVisor): the broker won't start with another runtime
unless `NODE_ENV` is `development` or `test`, and it logs a warning for every job it starts
without gVisor. The isolation checks under gVisor run in CI (`.github/workflows/isolation.yml`).

**There is no UI yet.** The web app is a placeholder until Phase 4 (the dashboard). The smoke test
below drives the API with `curl`, through these endpoints:

| Endpoint                                  | Used for                                       |
| ----------------------------------------- | ---------------------------------------------- |
| `POST /auth/login`                        | signing in (session cookies)                   |
| `POST /auth/password`                     | the first-login password change, if required   |
| `POST /auth/refresh`, `POST /auth/logout` | renewing and ending the session                |
| `GET /repositories`                       | finding your test repository's id              |
| `POST /repositories/:id/security-reviews` | starting a review (needs an `Idempotency-Key`) |
| `GET /runs/:id`                           | the run's status, cost and failure reason      |
| `GET /runs/:id/events`                    | the live log, as server-sent events            |
| `GET /runs/:id/findings`                  | the results                                    |

What runs where, locally:

| Process       | Where                        | Holds                                       |
| ------------- | ---------------------------- | ------------------------------------------- |
| API           | your shell (`node`)          | `.env`: database, GitHub App, worker token  |
| Worker        | your shell (`node`)          | worker token, broker token                  |
| Model gateway | container `ac-dev-gateway`   | your Anthropic API key, control token       |
| Broker        | container `ac-dev-broker`    | Docker socket, broker token, control token  |
| Sandbox       | one container per job (runc) | only its job's gateway credential (`acj_…`) |

## Before you start

- Docker Desktop with Docker Engine 28 or later (`docker version`); the broker refuses older ones.
- The usual local setup from the README: `pnpm install --frozen-lockfile`, `.env`, MySQL and
  Redis from `docker-compose.dev.yml`, migrations, an admin account, and the GitHub App installed
  on **your own test repository**.
- In `.env`, a `WORKER_API_TOKEN` of at least 32 characters (the API and the worker share it).
- An Anthropic API key (`sk-ant-api…`) for this. Give it a low monthly spend limit in the Claude
  Console. Each job may spend up to $5; the API allows $30 a day per repository and $50 a day in
  total.

Never write the API key to a file: not `.env`, not the compose file, not a script. Type it into
the one command that needs it, as below.

## Smoke test on a Mac

Run these from the repository root.

1. Build the three images:

   ```bash
   pnpm --filter @agent-console/shared build
   docker build -t ac-sandbox:dev -f apps/sandbox/Dockerfile .
   docker build -t ac-broker:dev -f apps/broker/Dockerfile .
   docker build -t ac-gateway:dev -f apps/gateway/Dockerfile .
   ```

2. Make the two local tokens, in this shell only:

   ```bash
   export BROKER_TOKEN="$(openssl rand -hex 32)"
   export GATEWAY_CONTROL_TOKEN="$(openssl rand -hex 32)"
   ```

3. Start the gateway and the broker. `read -rs` doesn't echo the key or put it in your shell
   history, and the key goes to this one command only, not to your shell's environment:

   ```bash
   read -rs AC_KEY            # paste the API key, then Enter
   ANTHROPIC_API_KEY="$AC_KEY" docker compose -f docker-compose.sandbox.dev.yml up -d
   unset AC_KEY
   docker compose -f docker-compose.sandbox.dev.yml logs --tail 20
   ```

   The gateway logs "model gateway listening", and the broker logs that it is listening.
   `docker inspect ac-dev-gateway` shows the key in the container's settings. That's acceptable
   on your own machine. Remove the container when you're done (step 8). Any later `up` that
   recreates the gateway needs the key again, the same way: without it the gateway refuses to
   start.

4. Start the API with your `.env`:

   ```bash
   pnpm build
   node --env-file=.env apps/api/dist/main.js
   ```

5. Start the worker in another terminal, from the same shell as step 2 (it needs `BROKER_TOKEN`):

   ```bash
   NODE_ENV=development BROKER_URL=http://127.0.0.1:4300 \
     node --env-file=.env apps/worker/dist/main.js
   ```

   With jobs on it logs only "worker health server listening". "agent jobs are off: BROKER_URL
   isn't set" means that variable didn't reach it; "agent jobs are off" alone means
   `WORKER_API_TOKEN` or `REDIS_URL` is missing from `.env`.

6. Run a review through the API. Use a third terminal, and keep it: the commands share shell
   variables.

   > runc is weaker than gVisor: review only your own or trusted repositories locally.

   **6.1 Check the preconditions.** Each of these must hold:

   ```bash
   API=http://localhost:4000            # the API's origin (API_PORT, 4000 by default)
   ORIGIN=http://localhost:3000         # one of the values of WEB_ORIGIN in your .env
   curl -s "$API/ready"                 # {"status":"ok"}: the API reaches MySQL and Redis
   curl -s http://localhost:4100/health # the worker is up
   docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' ac-dev-broker \
     | grep '^SANDBOX_RUNTIME='         # SANDBOX_RUNTIME=runc
   docker logs ac-dev-gateway 2>&1 | grep -c 'model gateway listening'   # 1 or more
   ```

   The Anthropic API key is in the gateway (step 3) and nowhere else. Don't put it in `.env`: the
   API and the worker read `.env` with `--env-file`, and they must never hold it. Docker Compose
   would also pick it up from there on its own.

   **6.2 Sign in.** The cookie jar holds your session tokens: keep it in a private temporary folder
   and delete it in 6.9. The password is read without echo and reaches `jq` through its
   environment, so it is in neither your shell history nor any command's arguments. The commands
   work in zsh (the macOS default) and bash:

   ```bash
   AC_DIR="$(mktemp -d)"; JAR="$AC_DIR/cookies.txt"
   printf 'Email: '; read -r AC_EMAIL
   printf 'Password: '; read -rs AC_PW; echo
   AC_EMAIL="$AC_EMAIL" AC_PW="$AC_PW" jq -n '{email: $ENV.AC_EMAIL, password: $ENV.AC_PW}' \
     | curl -sS -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
         --data-binary @- "$API/auth/login"
   ```

   It answers with your user, for example
   `{"id":"<user id>","email":"you@example.com","role":"admin","mustChangePassword":false}`.
   Every `POST` needs the `Origin` header and `Content-Type: application/json`: without them the
   API answers 403 "Origin not allowed" or 415. Starting a review needs the operator, approver or
   admin role.

   **Only if the answer says `"mustChangePassword":true`.** An admin who made your account with
   `POST /users` chose its first password, and every other route answers 403
   `password_change_required` until you replace it (the admin made with `admin:create` doesn't
   have to). Change it, which also gives you new cookies:

   ```bash
   printf 'New password (12 to 128 characters): '; read -rs AC_NEW_PW; echo
   AC_PW="$AC_PW" AC_NEW_PW="$AC_NEW_PW" \
     jq -n '{currentPassword: $ENV.AC_PW, newPassword: $ENV.AC_NEW_PW}' \
     | curl -sS -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
         --data-binary @- -w '%{http_code}\n' "$API/auth/password"     # 204
   unset AC_NEW_PW
   ```

   Then, in either case:

   ```bash
   unset AC_PW
   ```

   **6.3 Find the test repository.** List the connected repositories, then put your test
   repository's id in `REPO_ID` (replace `<owner>` and `<name>`):

   ```bash
   curl -sS -b "$JAR" "$API/repositories" \
     | jq -r '.items[] | "\(.id)  \(.owner)/\(.name)  disabled=\(.disabledAt)"'
   REPO_ID="$(curl -sS -b "$JAR" "$API/repositories" \
     | jq -r '.items[] | select(.owner == "<owner>" and .name == "<name>") | .id')"
   echo "$REPO_ID"                      # <repo id>; empty means no match
   ```

   **6.4 Start the review.** One new key per review:

   ```bash
   KEY="$(uuidgen | tr 'A-Z' 'a-z')"
   curl -sS -b "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
     -H "Idempotency-Key: $KEY" --data '{}' -o "$AC_DIR/run.json" -w '%{http_code}\n' \
     "$API/repositories/$REPO_ID/security-reviews"                       # 202
   RUN_ID="$(jq -r .id "$AC_DIR/run.json")"; echo "$RUN_ID"             # <run id>
   ```

   The answer is the run, with `"status":"queued"`. Other answers: 409 `review_already_active`
   (this repository has a review queued or running), 429 `review_limit_reached` (your limits, or
   the daily budgets of $30 per repository and $50 in total), and 503 "Agent jobs are off" (the
   API's `.env` lacks `WORKER_API_TOKEN` or the GitHub App settings).

   **6.5 Check the Idempotency-Key.** Send the same request with the same key, as a client would
   after a timeout. It must answer the same run and start nothing new:

   ```bash
   curl -sS -b "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
     -H "Idempotency-Key: $KEY" --data '{}' -o "$AC_DIR/run2.json" -w '%{http_code}\n' \
     "$API/repositories/$REPO_ID/security-reviews"                       # 202 again
   jq -r .id "$AC_DIR/run2.json"                                         # the same <run id>
   ```

   The answer is the stored one: the same JSON, perhaps with its fields in another order. 6.8
   checks that no second job exists. A new key, by contrast, would answer 409
   `review_already_active`.

   **6.6 Watch the run.** This checks every 15 seconds for up to 45 minutes (a job's limit is 30;
   it may wait in the queue first). The access token lasts 15 minutes, so the loop renews the
   session when the API answers 401:

   ```bash
   deadline=$(( $(date +%s) + 45 * 60 ))
   while :; do
     code=$(curl -sS -b "$JAR" -o "$AC_DIR/run.json" -w '%{http_code}' "$API/runs/$RUN_ID")
     if [ "$code" = 401 ]; then
       refresh=$(curl -sS -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" \
         -H "Content-Type: application/json" --data '{}' -o /dev/null -w '%{http_code}' \
         "$API/auth/refresh")
       [ "$refresh" = 204 ] || { echo "the session ended: sign in again (6.2)"; break; }
       continue
     fi
     [ "$code" = 200 ] || { echo "GET /runs answered $code"; break; }
     jq -r '"\(now | strftime("%H:%M:%S")) \(.status) cost=$\(.costUsd) reason=\(.failureReason)"' \
       "$AC_DIR/run.json"
     case "$(jq -r .status "$AC_DIR/run.json")" in succeeded | failed) break ;; esac
     [ "$(date +%s)" -lt "$deadline" ] || { echo "not finished after 45 minutes"; break; }
     sleep 15
   done
   ```

   | Status      | Meaning                                                                                                                                                                            |
   | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `queued`    | Waiting for the worker, or for the sandbox while another job runs. The API puts it back in the queue every minute; after two hours unstarted it fails with `not_started`.          |
   | `running`   | The worker has the source, and the agent is reviewing it in the sandbox.                                                                                                           |
   | `succeeded` | The agent finished and its findings were accepted. `costUsd` is the gateway's count.                                                                                               |
   | `failed`    | See `failureReason`: `source_error` (GitHub), `sandbox_error`, `agent_error`, `invalid_output`, `turn_limit`, `cost_limit`, `time_limit`, or `lease_expired` (the worker stopped). |

   **6.7 Read the results.** The findings are untrusted model output: read them as plain text.

   ```bash
   curl -sS -b "$JAR" "$API/runs/$RUN_ID/findings" \
     | jq -r '.items[] | "\(.severity)  \(.file):\(.line)  \(.title)  [\(.status)]"'
   curl -sS -b "$JAR" "$API/runs/$RUN_ID/findings?severity=high&limit=10" | jq .
   ```

   Optional: to watch the live log, start this in another terminal during 6.6, with the same
   `API`, `JAR` and `RUN_ID`. It prints server-sent events: `run` updates, `log` lines and
   `provisional` findings, and the API closes it when the run ends.

   ```bash
   curl -sS -N -b "$JAR" "$API/runs/$RUN_ID/events"
   ```

   **6.8 Check the database and the sandbox.** Read-only. Open the MySQL client of
   `docker-compose.dev.yml`. It asks for `MYSQL_ROOT_PASSWORD` from your `.env`; use the database
   name of your `DATABASE_URL`, `agent_console` by default:

   ```bash
   docker compose -f docker-compose.dev.yml exec mysql mysql -uroot -p agent_console
   ```

   Then paste, with your run's id:

   ```sql
   SET @run = '<run id>';
   SELECT id, status, stage, costUsd, finishedAt FROM Run WHERE id = @run;
   SELECT id, status, costUsd, costFinal, failureReason, turns FROM Job WHERE runId = @run;
   SELECT createdAt, actorType, action FROM AuditLog WHERE targetId = @run ORDER BY id;
   SELECT COUNT(*) AS findings FROM Finding WHERE runId = @run;
   ```

   Expect one Run and exactly one Job, although 6.5 sent the request twice. A finished job has
   `costFinal` 1 when the gateway knew its cost. The audit log has one `run.requested` (a replay
   isn't recorded again), then `job.started` and `job.finished`.

   **While the run is `running`**, check in another terminal that the sandbox holds no secret of
   another component and no real API key. This prints variable names and counts, never values:

   ```bash
   C="$(docker ps -q --filter label=agent-console.job)"
   [ -n "$C" ] || echo "no sandbox is running: the checks below would prove nothing"
   ENVS="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$C")"
   printf '%s\n' "$ENVS" | cut -d= -f1 | sort | tr '\n' ' '; echo
   printf '%s\n' "$ENVS" | grep -E '^(DATABASE_URL|MIGRATE_DATABASE_URL|REDIS_URL|MYSQL_[A-Z_]*|WORKER_API_TOKEN|BROKER_TOKEN|GATEWAY_CONTROL_TOKEN|GITHUB_[A-Z_]*|JWT_[A-Z_]*|TOKEN_ENCRYPTION_KEY|CLAUDE_CODE_OAUTH_TOKEN)=' \
     | cut -d= -f1                                               # nothing
   printf '%s\n' "$ENVS" | grep -c '^ANTHROPIC_API_KEY=acj_'    # 1: the job's own credential
   printf '%s\n' "$ENVS" | grep -c 'sk-ant-'                    # 0
   unset ENVS
   ```

   The names are `ANTHROPIC_API_KEY` (the job's `acj_…` credential), `ANTHROPIC_BASE_URL`, the
   image's `CLAUDE_CODE_*` and `DISABLE_*` settings, `HOME`, `NODE_ENV`, `NODE_VERSION`, `PATH`
   and `YARN_VERSION`. Also check that the broker's log says "this job runs without gVisor: use
   it for trusted repositories only", and that once the run has ended
   `docker ps -a --filter label=agent-console.job` and
   `docker network ls --filter label=agent-console.job` list nothing.

   **6.9 Sign out and remove the test run.** Sign out and delete the cookie jar:

   ```bash
   curl -sS -b "$JAR" -c "$JAR" -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
     --data '{}' -o /dev/null -w '%{http_code}\n' "$API/auth/logout"    # 204
   rm -rf "$AC_DIR"; unset AC_DIR JAR KEY RUN_ID REPO_ID
   ```

   To remove the test run from your local database, which also stops it counting towards
   today's budget, paste this in the MySQL client of 6.8:

   ```sql
   SET @run = '<run id>';
   START TRANSACTION;
   DELETE FROM Finding  WHERE runId = @run;
   DELETE FROM JobEvent WHERE runId = @run;
   DELETE FROM Job      WHERE runId = @run;
   DELETE FROM Run      WHERE id    = @run;
   COMMIT;
   ```

   The audit log keeps its rows: it is append-only. Stop the containers in step 8.

7. Optional checks:
   - Start a second review while one runs: it waits in the queue until the sandbox is free.
   - Stop the worker (Ctrl-C) during a job: the broker removes the job's container and network.

8. Stop everything:

   ```bash
   docker compose -f docker-compose.sandbox.dev.yml down --volumes   # also the socket's volume
   unset BROKER_TOKEN GATEWAY_CONTROL_TOKEN
   ```

## The isolation suite on your Mac

`pnpm --filter isolation test:local` runs the CI suite with runc. It needs no API key: it uses a
fake Anthropic API. It checks our own settings (tools, permissions, mounts, limits, networks,
cleanup), but under runc it proves nothing about isolation. Only the gVisor run in CI
(`test:runsc`) does.
