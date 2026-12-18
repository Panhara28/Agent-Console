import { readFileSync } from "node:fs";
import type { AgentRunner } from "./agent/agent-runner.js";
import { brokerClient } from "./agent/broker-client.js";
import { BrokerRunner } from "./agent/broker-runner.js";
import { ConfigError, type JobsConfig, loadBrokerConfig, loadJobsConfig } from "./config.js";
import { createHealthServer, parsePort } from "./health.js";
import { logToStdout as log } from "./log.js";
import { startWorker } from "./worker.js";

/**
 * Enough to wait for a source token that the API is fetching, and to give it back. The container
 * needs a longer `stop_grace_period` (docs/deploy-notes.md), or Docker ends the process first.
 */
const SHUTDOWN_MS = 55_000;

/** The sandbox, through the broker. Without BROKER_URL no job is taken from the queue. */
function createRunner(): AgentRunner | null {
  try {
    const broker = loadBrokerConfig(process.env, (path) => readFileSync(path));
    return broker ? new BrokerRunner(brokerClient(broker)) : null;
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

function readConfig(): JobsConfig | null {
  try {
    return loadJobsConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = readConfig();
const runner = createRunner();
const worker = config && runner ? startWorker({ config, runner, log }) : null;
if (!worker) {
  log("info", config ? "agent jobs are off: BROKER_URL isn't set" : "agent jobs are off");
}

const port = parsePort(process.env.WORKER_HEALTH_PORT, 4100);
const server = createHealthServer();
server.listen(port, () => log("info", "worker health server listening", { port }));

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(1), SHUTDOWN_MS).unref();
  server.close();
  void (worker?.close() ?? Promise.resolve()).then(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
