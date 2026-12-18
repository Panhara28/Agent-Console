// The model gateway of the isolation suite: the real gateway's code (from its image), with the
// fake Anthropic API as its upstream, in the same container on 127.0.0.1. The real entry point
// never takes an upstream from its environment (apps/gateway/src/proxy-server.ts); this file
// exists only in the test image, never in apps/gateway.
import { lstatSync, unlinkSync } from "node:fs";
import { loadConfig } from "/app/dist/config.js";
import { createControlServer } from "/app/dist/control-server.js";
import { JobRegistry } from "/app/dist/jobs.js";
import { logToStdout as log } from "/app/dist/log.js";
import { createProxyServer } from "/app/dist/proxy-server.js";
import { createFakeAnthropic } from "./fake-anthropic.mjs";

const FAKE_PORT = 4299;
const fake = createFakeAnthropic();

if (process.env.ISOLATION_FAKE_ONLY === "1") {
  // The control run: the CLI talks to the fake directly, on a network of its own.
  fake.listen(FAKE_PORT, "0.0.0.0", () => log("info", "fake Anthropic API listening"));
} else {
  await new Promise((resolve) => fake.listen(FAKE_PORT, "127.0.0.1", resolve));
  const config = loadConfig(process.env);
  const registry = new JobRegistry();
  const proxy = createProxyServer({
    registry,
    apiKey: config.apiKey,
    log,
    origin: `http://127.0.0.1:${FAKE_PORT}`,
  });
  const control = createControlServer({ registry, token: config.controlToken, log });
  proxy.listen(config.port, () =>
    log("info", "isolation gateway listening", { port: config.port }),
  );
  if (lstatSync(config.controlSocket, { throwIfNoEntry: false })?.isSocket())
    unlinkSync(config.controlSocket);
  process.umask(0o117);
  control.listen(config.controlSocket, () => log("info", "control API listening"));
}
process.on("SIGTERM", () => process.exit(0));
