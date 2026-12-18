# Running agent jobs locally (runc, trusted repositories only)

> **runc mode is for trusted repositories only.** On your Mac the sandbox runs with Docker's
> default runtime, `runc`, not gVisor. runc shares the kernel of Docker Desktop's VM with every
> other container there, so it is no isolation boundary against a hostile repository. Review only
> repositories you wrote or fully trust, such as your own test repository. Never point a local
> setup at a stranger's repository, a fork, or a pull request from outside.

Production refuses anything but `runsc` (gVisor): the broker won't start with another runtime
unless `NODE_ENV` is `development` or `test`, and it logs a warning for every job it starts
without gVisor. The isolation checks under gVisor run in CI (`.github/workflows/isolation.yml`).

What runs where, locally:

| Process       | Where                        | Holds                                       |
| ------------- | ---------------------------- | ------------------------------------------- |
| API, web      | your shell (`node`, `next`)  | `.env`: database, GitHub App, worker token  |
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

4. Start the API and the web app as usual, with your `.env`:

   ```bash
   pnpm build
   node --env-file=.env apps/api/dist/main.js
   pnpm --filter web dev                     # in another terminal
   ```

5. Start the worker in another terminal, from the same shell as step 2 (it needs `BROKER_TOKEN`):

   ```bash
   NODE_ENV=development BROKER_URL=http://127.0.0.1:4300 \
     node --env-file=.env apps/worker/dist/main.js
   ```

   It logs that it takes jobs. If it says "agent jobs are off: BROKER_URL isn't set", the
   variable didn't reach it.

6. In the web app, open your test repository and start a security review. Then check:
   - the run's live log shows the stages and ends with `succeeded`, and findings appear;
   - the broker's log has "this job runs without gVisor: use it for trusted repositories only";
   - the run shows a cost, and the job's cost is marked final (`Job.costFinal` in the database);
   - `docker ps -a --filter label=agent-console.job` and
     `docker network ls --filter label=agent-console.job` are empty once the job has ended.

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
