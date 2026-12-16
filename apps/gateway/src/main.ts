import { lstatSync, unlinkSync } from "node:fs";
import { ConfigError, type GatewayConfig, loadConfig } from "./config.js";
import { createControlServer } from "./control-server.js";
import { JobRegistry } from "./jobs.js";
import { logToStdout as log } from "./log.js";
import { createProxyServer } from "./proxy-server.js";

function readConfig(): GatewayConfig {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

/** A killed gateway leaves its socket behind. */
function removeOldSocket(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
}

const config = readConfig();
const registry = new JobRegistry();
const proxy = createProxyServer({ registry, apiKey: config.apiKey, log });
const control = createControlServer({ registry, token: config.controlToken, log });

proxy.listen(config.port, () => log("info", "model gateway listening", { port: config.port }));
removeOldSocket(config.controlSocket);
// The broker runs as another user of the same group.
process.umask(0o117);
control.listen(config.controlSocket, () => log("info", "control API listening"));

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  // Cuts off running requests, so closing doesn't wait for them.
  registry.endAll();
  setTimeout(() => process.exit(1), 5_000).unref();
  proxy.close(() => control.close(() => process.exit(0)));
  proxy.closeIdleConnections();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
