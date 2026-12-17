import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  JobIdParamSchema,
  RegisterGatewayJobRequestSchema,
  type RegisterGatewayJobResponse,
} from "@agent-console/shared";
import { HttpError, readJson, sendJson } from "./http.js";
import type { JobRegistry } from "./jobs.js";
import type { Log } from "./log.js";

const BODY_LIMITS = { maxBytes: 4 * 1024, maxValues: 100 };

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * For the broker only. It listens on a Unix socket, which no sandbox can reach over the network,
 * and asks for the broker's credential as well.
 */
export function createControlServer(options: {
  registry: JobRegistry;
  token: string;
  log: Log;
}): Server {
  const expected = digest(`Bearer ${options.token}`);
  return createServer((req, res) => {
    void handle(req, res, options, expected).catch((err: unknown) => {
      const known = err instanceof HttpError;
      if (!known) options.log("error", "a control request failed");
      sendJson(res, known ? err.status : 500, { error: known ? err.message : "failed" });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  { registry, log }: { registry: JobRegistry; log: Log },
  expected: Buffer,
): Promise<void> {
  if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected)) {
    throw new HttpError(401, "unauthorized");
  }
  if (req.method === "POST" && req.url === "/jobs") {
    const body = RegisterGatewayJobRequestSchema.safeParse(await readJson(req, BODY_LIMITS));
    if (!body.success) throw new HttpError(400, "invalid_request");
    const credential = registry.register(body.data);
    if (credential === null) throw new HttpError(409, "job_refused");
    log("info", "job registered", { jobId: body.data.jobId });
    sendJson(res, 201, { credential } satisfies RegisterGatewayJobResponse);
    return;
  }
  const jobId = JobIdParamSchema.safeParse(/^\/jobs\/([^/?]+)$/.exec(req.url ?? "")?.[1]);
  if (!jobId.success) throw new HttpError(404, "not_found");
  if (req.method !== "GET" && req.method !== "DELETE") throw new HttpError(405, "not_allowed");
  const ending = req.method === "DELETE";
  const usage = ending ? registry.end(jobId.data) : registry.usage(jobId.data);
  if (usage === null) throw new HttpError(404, "not_found");
  if (ending) log("info", "job ended", { jobId: jobId.data, costUsd: usage.costUsd });
  sendJson(res, 200, usage);
}
