import { type IncomingMessage, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { type RunStreamMessage, RunStreamMessageSchema } from "@agent-console/shared";

export interface EventStream {
  status: number;
  headers: IncomingMessage["headers"];
  /** Everything received so far. */
  raw: () => string;
  /** `sse` is the SSE id, which the message itself repeats. */
  messages: { sse: string | undefined; message: RunStreamMessage }[];
  /** Resolves once the server has ended the response. */
  ended: Promise<void>;
  isEnded: () => boolean;
  pause: () => void;
  close: () => void;
}

/** A browser's side of GET /runs/:id/events. The app must be listening. */
export function openStream(
  app: INestApplication,
  runId: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<EventStream> {
  const { port } = app.getHttpServer().address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: `/runs/${runId}/events`, method, headers, agent: false },
      (res) => {
        let raw = "";
        let parsed = 0;
        let isEnded = false;
        const messages: EventStream["messages"] = [];
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          raw += chunk;
          for (let end; (end = raw.indexOf("\n\n", parsed)) !== -1; parsed = end + 2) {
            const lines = raw.slice(parsed, end).split("\n");
            const field = (name: string) =>
              lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
            const data = field("data");
            if (data === undefined || res.statusCode !== 200) continue;
            messages.push({
              sse: field("id"),
              message: RunStreamMessageSchema.parse(JSON.parse(data)),
            });
          }
        });
        const ended = new Promise<void>((done) => {
          res.on("close", () => {
            isEnded = true;
            done();
          });
        });
        res.on("error", () => undefined);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          raw: () => raw,
          messages,
          ended,
          isEnded: () => isEnded,
          pause: () => void res.pause(),
          close: () => void req.destroy(),
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Waits until it is true, or fails after 4 s. */
export async function until(what: string, isTrue: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (isTrue()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting until ${what}`);
}
