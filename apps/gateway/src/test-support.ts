import type { AddressInfo } from "node:net";
import type { Server, ServerResponse } from "node:http";
import { createServer, type IncomingHttpHeaders } from "node:http";

export const API_KEY = "sk-ant-api03-test-only-key-000000000000";
export const JOB_ID = "01890a5d-ac96-774b-bcce-b302099a8057";

export async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting until ${what}`);
}

export const sse = (type: string, data: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

export const STREAM = {
  start: sse("message_start", {
    message: {
      usage: {
        input_tokens: 1_000,
        cache_creation_input_tokens: 2_000,
        cache_read_input_tokens: 10_000,
        output_tokens: 1,
      },
    },
  }),
  text: sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hé" } }),
  delta: sse("message_delta", {
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 500 },
  }),
  stop: sse("message_stop"),
};
/** 1000 x 4 + 2000 x 5 + 10000 x 0.2 + 500 x 20 millionths. */
export const STREAM_COST_USD = 0.026;

export interface Received {
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

/** Stands in for api.anthropic.com. */
export class FakeAnthropic {
  static readonly complete = (res: ServerResponse): void => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(STREAM.start + STREAM.text + STREAM.delta + STREAM.stop);
  };

  readonly received: Received[] = [];
  inputTokens = 1_000;
  answer: (res: ServerResponse) => void = FakeAnthropic.complete;
  readonly server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk: Buffer) => (text += chunk.toString()));
    req.on("end", () => {
      const url = req.url ?? "";
      const body = JSON.parse(text) as Record<string, unknown>;
      this.received.push({ url, headers: req.headers, body });
      if (url.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ input_tokens: this.inputTokens }));
      } else this.answer(res);
    });
  });

  reset(): void {
    this.received.length = 0;
    this.inputTokens = 1_000;
    this.answer = FakeAnthropic.complete;
  }
}
