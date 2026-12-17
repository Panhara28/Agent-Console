import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { Socket } from "node:net";
import type { HealthResponse } from "@agent-console/shared";
import { z } from "zod";
import { HttpError, readJson, sendJson } from "./http.js";
import type { GatewayJob, JobRegistry, Refusal } from "./jobs.js";
import type { Log } from "./log.js";
import { ALLOWED_BETAS, ANTHROPIC_VERSION, MAX_BODY_BYTES, MAX_JSON_VALUES } from "./policy.js";
import { costMicros, worstCaseMicros } from "./pricing.js";
import {
  CountTokensRequestSchema,
  type MessagesRequest,
  MessagesRequestSchema,
} from "./request-schema.js";
import { UsageReader } from "./usage-reader.js";

export const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const MESSAGES = "/v1/messages";
const COUNT_TOKENS = "/v1/messages/count_tokens";
/** Anthropic adds some tokens of its own, such as instructions for tool use. */
const EXTRA_INPUT_TOKENS = 2_000;
/** Anthropic calls its count an estimate. */
const COUNT_MARGIN = 1.1;
const BODY_LIMITS = { maxBytes: MAX_BODY_BYTES, maxValues: MAX_JSON_VALUES };

export interface ProxyOptions {
  registry: JobRegistry;
  apiKey: string;
  log: Log;
  /** For tests. Never from the environment: the API key is sent there. */
  origin?: string;
}

interface Upstream {
  path: typeof MESSAGES | typeof COUNT_TOKENS;
  betas: string;
  signal: AbortSignal;
}

const ErrorSchema = z.object({ error: z.object({ type: z.string().regex(/^[a-z_]{1,50}$/) }) });
const CountSchema = z.object({ input_tokens: z.number().int().min(0) });

const REFUSALS: Record<Refusal, [number, string]> = {
  ended: [401, "Unknown credential"],
  request_limit: [403, "The job has used all its requests"],
  token_limit: [403, "The job has used all its tokens"],
  cost_limit: [403, "The request doesn't fit in the job's budget"],
  // The CLI waits and tries again.
  parallel_limit: [429, "Too many requests at once"],
};
const refuse = (refusal: Refusal) => new HttpError(...REFUSALS[refusal]);

/**
 * The only thing a sandbox can reach. It checks a request, sets its highest possible cost aside,
 * and sends it on with the real API key.
 */
export function createProxyServer(options: ProxyOptions): Server {
  const proxy = new Proxy(options);
  // Only the sandbox connects. A connection that sends nothing must not keep others out for long.
  const server = createServer(
    {
      headersTimeout: 10_000,
      requestTimeout: 60_000,
      keepAliveTimeout: 5_000,
      connectionsCheckingInterval: 5_000,
    },
    (req, res) => void proxy.handle(req, res),
  );
  server.maxConnections = 64;
  return server;
}

class Proxy {
  /** Connections with a request running. */
  private readonly busy = new WeakSet<Socket>();

  constructor(private readonly options: ProxyOptions) {}

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { status: "ok" } satisfies HealthResponse);
      return;
    }
    // One request at a time on each connection, as the CLI sends them. Pipelined requests would
    // each wait for a connection that may already be gone.
    const { socket } = req;
    if (this.busy.has(socket)) {
      socket.destroy();
      return;
    }
    this.busy.add(socket);
    const gone = new AbortController();
    res.once("close", () => {
      this.busy.delete(socket);
      gone.abort();
    });
    res.on("error", () => undefined);
    try {
      await this.forward(req, res, gone.signal);
    } catch (err) {
      const known = err instanceof HttpError;
      // Never the message of another error: it can quote a request.
      if (!known && !gone.signal.aborted) {
        this.options.log("error", "a request failed", {
          error: err instanceof Error ? err.name : "unknown",
        });
      }
      const status = known ? err.status : 502;
      sendJson(
        res,
        status,
        {
          type: "error",
          error: {
            type: status < 500 ? "invalid_request_error" : "api_error",
            message: `Gateway: ${known ? err.message : "the request failed"}`,
          },
        },
        known ? err.headers : {},
      );
    }
  }

  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    gone: AbortSignal,
  ): Promise<void> {
    const [path, query] = (req.url ?? "").split("?", 2);
    if (req.method !== "POST" || (path !== MESSAGES && path !== COUNT_TOKENS)) {
      throw new HttpError(404, "Not found");
    }
    if (query !== undefined && query !== "beta=true") throw new HttpError(400, "Unknown query");
    const credential = req.headers["x-api-key"];
    const job = this.options.registry.find(typeof credential === "string" ? credential : undefined);
    if (!job) throw refuse("ended");
    const betas = allowedBetas(req);

    // Before the body is read, so a job can't fill the memory. The job's signal is joined only
    // now: refused requests must not add up on it.
    const refusal = job.enter();
    if (refusal) throw this.refused(job, refusal);
    const upstream = { betas, signal: AbortSignal.any([gone, job.signal]) };
    const stopReading = () => req.destroy();
    upstream.signal.addEventListener("abort", stopReading, { once: true });
    try {
      const body = await readJson(req, BODY_LIMITS);
      if (path === COUNT_TOKENS) {
        parse(CountTokensRequestSchema, body);
        const inputTokens = await this.count(body, { ...upstream, path });
        sendJson(res, 200, { input_tokens: inputTokens });
        return;
      }
      const request = parse(MessagesRequestSchema, body);
      await this.messages(job, request, body as object, res, { ...upstream, path });
    } finally {
      upstream.signal.removeEventListener("abort", stopReading);
      job.leave();
    }
  }

  private refused(job: GatewayJob, reason: Refusal): HttpError {
    if (job.isNewRefusal(reason)) this.options.log("warn", "requests are refused", { reason });
    return refuse(reason);
  }

  private async messages(
    job: GatewayJob,
    request: MessagesRequest,
    body: object,
    res: ServerResponse,
    upstream: Upstream,
  ): Promise<void> {
    const { model, max_tokens: maxTokens } = request;
    // What was checked is what is sent: written again from the parsed value, and without the CLI's
    // device and session ids.
    const json = JSON.stringify({ ...body, metadata: undefined });
    const worst = (inputTokens: number) =>
      worstCaseMicros(model, inputTokens + EXTRA_INPUT_TOKENS, maxTokens);

    // A token is at least one byte. That is far too high for most texts, so ask for a count
    // before refusing.
    let micros = worst(Buffer.byteLength(json));
    let reservation = job.reserve(micros);
    if (!reservation) {
      const countBody = {
        ...body,
        max_tokens: undefined,
        stream: undefined,
        metadata: undefined,
      };
      const inputTokens = await this.count(countBody, { ...upstream, path: COUNT_TOKENS });
      micros = worst(Math.ceil(inputTokens * COUNT_MARGIN));
      reservation = job.reserve(micros);
    }
    if (!reservation) throw this.refused(job, job.ended ? "ended" : "cost_limit");

    // From here on, anything unclear counts as the whole reservation.
    try {
      const answer = await this.send(json, upstream);
      if (!answer.ok) {
        // Not billed.
        reservation.settle({
          micros: 0,
          tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
        });
        await this.sendError(answer, res);
        return;
      }
      const tokens = await pipe(answer, res, upstream.signal);
      if (tokens) {
        const actual = costMicros(model, tokens);
        if (actual > micros) this.options.log("error", "a request cost more than was reserved");
        reservation.settle({ micros: actual, tokens });
      } else {
        this.options.log("warn", "a response ended early: its whole reservation counts");
      }
    } finally {
      reservation.settle();
    }
  }

  private async count(body: unknown, upstream: Upstream): Promise<number> {
    const answer = await this.send(JSON.stringify(body), upstream);
    if (!answer.ok) {
      await answer.body?.cancel();
      this.options.log("warn", "counting tokens failed", { status: answer.status });
      throw new HttpError(answer.status === 429 ? 429 : 502, "Counting tokens failed");
    }
    return CountSchema.parse(await answer.json()).input_tokens;
  }

  private send(body: string, { path, betas, signal }: Upstream): Promise<Response> {
    // A fixed set of headers: nothing else from the sandbox goes out.
    return fetch(`${this.options.origin ?? ANTHROPIC_ORIGIN}${path}?beta=true`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        // The token counts are read from the stream.
        "Accept-Encoding": "identity",
        "User-Agent": "agent-console-gateway",
        "anthropic-version": ANTHROPIC_VERSION,
        ...(betas ? { "anthropic-beta": betas } : {}),
        "x-api-key": this.options.apiKey,
      },
      body,
    });
  }

  private async sendError(answer: Response, res: ServerResponse): Promise<void> {
    this.options.log("warn", "Anthropic refused a request", { status: answer.status });
    const retryAfter = answer.headers.get("retry-after");
    const headers: Record<string, string> =
      retryAfter && /^\d{1,6}$/.test(retryAfter) ? { "Retry-After": retryAfter } : {};
    // The gateway's own key is wrong or blocked: not the sandbox's concern.
    if (answer.status === 401 || answer.status === 403) {
      await answer.body?.cancel();
      throw new HttpError(502, "Anthropic refused the gateway's credential");
    }
    // The type only: Anthropic's text can name the organization or its limits.
    const error = ErrorSchema.safeParse(await answer.json().catch(() => null));
    const type = error.success ? error.data.error.type : "api_error";
    const message = `Anthropic answered with status ${answer.status}`;
    sendJson(res, answer.status, { type: "error", error: { type, message } }, headers);
  }
}

function allowedBetas(req: IncomingMessage): string {
  if (req.headers["anthropic-version"] !== ANTHROPIC_VERSION) {
    throw new HttpError(400, "Unsupported anthropic-version");
  }
  const betas = [req.headers["anthropic-beta"] ?? []]
    .flat()
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value !== "");
  if (betas.some((beta) => !ALLOWED_BETAS.has(beta))) {
    throw new HttpError(400, "An anthropic-beta value is not allowed");
  }
  return betas.join(",");
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  // Where, not what: the values are repository content.
  const where = (issue?.path ?? []).map(String).join(".").slice(0, 200) || "body";
  throw new HttpError(400, `The request is not allowed (${where}: ${issue?.code ?? "invalid"})`);
}

/** Passes the stream on as it arrives. The counts, or null if it ended early. */
async function pipe(answer: Response, res: ServerResponse, signal: AbortSignal) {
  const reader = new UsageReader();
  if (!answer.body || !answer.headers.get("content-type")?.startsWith("text/event-stream")) {
    throw new HttpError(502, "Anthropic's answer is not an event stream");
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      reader.push(chunk);
      done(null, chunk);
    },
  });
  try {
    // With the stream's own backpressure; it ends the answer, or fails when either side goes.
    await pipeline(Readable.fromWeb(answer.body as WebReadableStream<Uint8Array>), count, res, {
      signal,
    });
  } catch {
    // The client left, the job ended, or the connection to Anthropic broke.
    res.destroy();
  }
  return reader.result();
}
