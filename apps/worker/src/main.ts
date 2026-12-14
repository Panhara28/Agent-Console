import { createHealthServer, parsePort } from "./health.js";

// Phase 0: only the health server. The BullMQ consumer and the AgentRunner (claude -p) arrive in Phase 3.
const port = parsePort(process.env.WORKER_HEALTH_PORT, 4100);
const server = createHealthServer();

server.listen(port, () => {
  process.stdout.write(
    `${JSON.stringify({ level: "info", msg: "worker health server listening", port })}\n`,
  );
});

function shutdown(): void {
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
