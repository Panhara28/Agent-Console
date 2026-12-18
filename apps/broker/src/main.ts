import { ConfigError, type BrokerConfig, loadConfig } from "./config.js";
import { dockerCli } from "./docker.js";
import { gatewayControl } from "./gateway-client.js";
import { logToStdout as log } from "./log.js";
import { engineSupported } from "./policy.js";
import { removeOrphans } from "./sandbox-job.js";
import { createBrokerServer } from "./server.js";

const ORPHAN_SWEEP_MS = 5 * 60_000;

function readConfig(): BrokerConfig {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

const config = readConfig();
const { server, running } = createBrokerServer({
  token: config.token,
  ...(config.tls ? { tls: config.tls } : {}),
  docker: dockerCli,
  gateway: gatewayControl(config.gatewaySocket, config.gatewayToken),
  settings: config.sandbox,
  gatewayContainer: config.gatewayContainer,
  log,
});

// Isolation depends on the engine's version: refuse to start on one that is too old.
const engine = await dockerCli.run(["version", "--format", "{{.Server.Version}}"]).catch(() => "");
if (!engineSupported(engine)) {
  log("error", "Docker Engine 28 or later is required", { engine: engine.slice(0, 40) });
  process.exit(1);
}

const sweep = () =>
  removeOrphans(dockerCli, config.gatewayContainer, running, log).catch(() =>
    log("error", "removing orphaned sandboxes failed"),
  );
// Before the first job: a crash can have left sandboxes behind.
await sweep();
setInterval(() => void sweep(), ORPHAN_SWEEP_MS).unref();
server.listen(config.port, () => log("info", "broker listening", { port: config.port }));

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  // Closing the connections ends their jobs, which destroys the sandboxes.
  server.close(() => process.exit(0));
  server.closeAllConnections();
  setTimeout(() => process.exit(1), 30_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
