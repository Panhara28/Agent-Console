import { z } from "zod";
import type { TokenUsage } from "./pricing.js";

const count = z.number().int().min(0);
// Not strict: the API may add fields. A count that must be there and isn't makes the cost unknown.
const usageSchema = z.object({
  input_tokens: count.nullish(),
  cache_creation_input_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
  output_tokens: count.nullish(),
});
const startUsage = usageSchema.extend({ input_tokens: count });
const finalUsage = usageSchema.extend({ output_tokens: count });
const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_start"), message: z.object({ usage: startUsage }) }),
  z.object({ type: z.literal("message_delta"), usage: finalUsage }),
  z.object({ type: z.literal("message_stop") }),
]);

const MAX_LINE = 4 * 1024 * 1024;
const COUNTED = /^data: ?\{\s*"type"\s*:\s*"message_(start|delta|stop)"/;

/** Reads the token counts from a stream of server-sent events while it passes through. */
export class UsageReader {
  private readonly decoder = new TextDecoder();
  private rest = "";
  private broken = false;
  private started = false;
  private delta = false;
  private stopped = false;
  private readonly tokens: TokenUsage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };

  push(chunk: Uint8Array): void {
    if (this.broken) return;
    const lines = (this.rest + this.decoder.decode(chunk, { stream: true })).split("\n");
    this.rest = lines.pop() ?? "";
    if (this.rest.length > MAX_LINE) this.broken = true;
    for (const line of lines) if (COUNTED.test(line)) this.read(line.slice("data:".length));
  }

  /** Null unless the stream was complete, with its final counts. */
  result(): TokenUsage | null {
    return !this.broken && this.started && this.delta && this.stopped ? this.tokens : null;
  }

  private read(json: string): void {
    let event: z.infer<typeof eventSchema>;
    try {
      event = eventSchema.parse(JSON.parse(json));
    } catch {
      this.broken = true;
      return;
    }
    if (event.type === "message_stop") {
      this.stopped = true;
      return;
    }
    const usage = event.type === "message_start" ? event.message.usage : event.usage;
    if (event.type === "message_start") this.started = true;
    else this.delta = true;
    // Totals so far, not differences.
    const { tokens } = this;
    tokens.input = Math.max(tokens.input, usage.input_tokens ?? 0);
    tokens.cacheWrite = Math.max(tokens.cacheWrite, usage.cache_creation_input_tokens ?? 0);
    tokens.cacheRead = Math.max(tokens.cacheRead, usage.cache_read_input_tokens ?? 0);
    tokens.output = Math.max(tokens.output, usage.output_tokens ?? 0);
  }
}
