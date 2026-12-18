import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  type BrokerJobQuery,
  type BrokerLine,
  BrokerLineSchema,
  BrokerSlotSchema,
} from "@agent-console/shared";

export interface BrokerSettings {
  /** https:// in production, with our private CA. */
  url: string;
  token: string;
  ca?: Buffer;
}

/** Our own words, safe to log. */
export class BrokerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrokerError";
  }
}

export interface BrokerClient {
  /** Whether a job could start now. False when the broker is busy or away. */
  slotFree(): Promise<boolean>;
  /** Starts the job; its lines end with an `end` line. Aborting the signal ends the job. */
  run(
    jobId: string,
    query: BrokerJobQuery,
    input: Buffer,
    signal: AbortSignal,
  ): AsyncGenerator<BrokerLine, void, void>;
}

/** The broker's lines are checked too: a compromised broker is still outside our trust. */
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const SLOT_TIMEOUT_MS = 5_000;

export function brokerClient(settings: BrokerSettings): BrokerClient {
  const base = new URL(settings.url);
  const send = base.protocol === "https:" ? httpsRequest : httpRequest;
  const open = (
    method: string,
    path: string,
    signal: AbortSignal,
    body?: Buffer,
  ): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      const req = send(
        new URL(path, base),
        {
          method,
          signal,
          headers: {
            authorization: `Bearer ${settings.token}`,
            ...(body
              ? { "content-type": "application/octet-stream", "content-length": body.length }
              : {}),
          },
          ...(settings.ca ? { ca: settings.ca } : {}),
          // Only our CA; never the system's, and never an unchecked certificate.
          rejectUnauthorized: true,
        },
        resolve,
      );
      req.on("error", () => reject(new BrokerError("The broker can't be reached")));
      req.end(body);
    });

  return {
    async slotFree() {
      try {
        const res = await open("GET", "/slot", AbortSignal.timeout(SLOT_TIMEOUT_MS));
        const parsed = BrokerSlotSchema.safeParse(
          JSON.parse((await readAll(res, 1024)).toString()),
        );
        return res.statusCode === 200 && parsed.success && parsed.data.free;
      } catch {
        return false;
      }
    },
    async *run(jobId, query, input, signal) {
      const search = new URLSearchParams({
        type: query.type,
        maxTurns: String(query.maxTurns),
        maxCostUsd: String(query.maxCostUsd),
        timeLimitSeconds: String(query.timeLimitSeconds),
      });
      const res = await open("POST", `/jobs/${jobId}?${search.toString()}`, signal, input);
      if (res.statusCode !== 200) {
        res.resume();
        throw new BrokerError(`The broker answered ${res.statusCode ?? 0}`);
      }
      for await (const line of lines(res)) {
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          throw new BrokerError("The broker sent a line that isn't JSON");
        }
        const parsed = BrokerLineSchema.safeParse(json);
        if (!parsed.success) throw new BrokerError("The broker sent an invalid line");
        yield parsed.data;
        if (parsed.data.t === "end") return;
      }
      throw new BrokerError("The broker's answer ended early");
    },
  };
}

async function readAll(res: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw new BrokerError("The broker's answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function* lines(res: IncomingMessage): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let rest = "";
  for await (const chunk of res as AsyncIterable<Buffer>) {
    let text: string;
    try {
      text = rest + decoder.decode(chunk, { stream: true });
    } catch {
      throw new BrokerError("The broker sent text that isn't UTF-8");
    }
    const parts = text.split("\n");
    rest = parts.pop() ?? "";
    if (rest.length > MAX_LINE_BYTES)
      throw new BrokerError("The broker sent a line that is too long");
    for (const part of parts) if (part !== "") yield part;
  }
  if (rest !== "") yield rest;
}
