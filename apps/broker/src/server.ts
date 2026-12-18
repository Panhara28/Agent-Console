import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { BrokerJobQuerySchema, JobIdParamSchema } from "@agent-console/shared";
import type { Log } from "./log.js";
import { clamp, MAX_INPUT_BYTES, MAX_JOBS } from "./policy.js";
import { runSandboxJob, type SandboxJobOptions } from "./sandbox-job.js";

export interface BrokerServerOptions extends SandboxJobOptions {
  token: string;
  /** Required in production: the worker connects across the network. */
  tls?: { cert: Buffer; key: Buffer };
  log: Log;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** The worker's only way to the sandboxes. It can create a job, read it, and end it by leaving. */
export function createBrokerServer(options: BrokerServerOptions): {
  server: Server;
  running: ReadonlySet<string>;
} {
  const running = new Set<string>();
  const expected = digest(`Bearer ${options.token}`);
  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: "failed" });
      else res.destroy();
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://broker");
    if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { status: "ok" });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
      return send(res, 401, { error: "unauthorized" });
    }
    if (req.method === "GET" && url.pathname === "/slot") {
      return send(res, 200, { free: running.size < MAX_JOBS });
    }
    const match = /^\/jobs\/([^/]+)$/.exec(url.pathname);
    const jobId = JobIdParamSchema.safeParse(match?.[1]);
    const query = BrokerJobQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (req.method !== "POST" || !jobId.success) return send(res, 404, { error: "not_found" });
    if (!query.success) return send(res, 400, { error: "invalid_request" });
    if (running.has(jobId.data)) return send(res, 409, { error: "job_running" });
    if (running.size >= MAX_JOBS) return send(res, 409, { error: "busy" });
    running.add(jobId.data);
    try {
      await serveJob(req, res, { ...clamp({ jobId: jobId.data, ...query.data }) });
    } finally {
      running.delete(jobId.data);
    }
  }

  async function serveJob(
    req: IncomingMessage,
    res: ServerResponse,
    request: Parameters<typeof runSandboxJob>[0],
  ): Promise<void> {
    const left = new AbortController();
    res.once("close", () => left.abort());
    req.socket.once("close", () => left.abort());
    options.log("info", "job started", { jobId: request.jobId });
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    // Now: the worker learns the job started before the sandbox writes anything.
    res.flushHeaders();
    const input = limited(req, MAX_INPUT_BYTES);
    for await (const line of runSandboxJob(request, input, left.signal, options)) {
      if (res.writableEnded || res.destroyed) continue;
      res.write(`${JSON.stringify(line)}\n`);
      if (line.t === "end") {
        options.log("info", "job ended", { jobId: request.jobId, reason: line.reason });
      }
    }
    res.end();
  }

  const server = options.tls
    ? createHttpsServer({ ...options.tls, minVersion: "TLSv1.3" }, handler)
    : createHttpServer(handler);
  server.headersTimeout = 10_000;
  // A job's body and answer last as long as the job.
  server.requestTimeout = 0;
  return { server, running };
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function* limited(req: IncomingMessage, max: number): AsyncGenerator<Buffer> {
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > max) throw new Error("The input is too large");
    yield chunk;
  }
}
