import { createServer, type Server } from "node:http";
import type { HealthResponse } from "@agent-console/shared";

const OK_BODY = JSON.stringify({ status: "ok" } satisfies HealthResponse);

/**
 * Minimal liveness endpoint for the container healthcheck (GET /health).
 * Everything else returns 404. It exposes no job or config information.
 */
export function createHealthServer(): Server {
  return createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(OK_BODY);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
}

export function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${value}`);
  }
  return port;
}
