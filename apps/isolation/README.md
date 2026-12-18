# Isolation suite

Runs the real broker, the real gateway code and the sandbox image under Docker, against a fake
Anthropic API, and checks that a job can't get out of its sandbox. It never uses a real API key
or the internet.

- `pnpm --filter isolation test:runsc`: under gVisor, as in production. CI runs this
  (`.github/workflows/isolation.yml`) on a runner with `runsc` installed.
- `pnpm --filter isolation test:local`: under `runc`, on a laptop. It checks the same things
  except the gVisor kernel itself; it is no proof of isolation.

Both build the images first (`ac-sandbox`, `ac-broker`, `ac-gateway`, and the test gateway in
`gateway/`). The fake API is `gateway/fake-anthropic.mjs`; what it checks is in
`src/isolation.test.ts`. The test gateway image exists only for this suite.
