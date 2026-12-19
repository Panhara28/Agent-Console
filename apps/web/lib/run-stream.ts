import {
  type Run,
  type RunStreamMessage,
  RunStreamMessageSchema,
  TOO_MANY_STREAMS,
} from "@agent-console/shared";
import { ApiError } from "@/lib/api";

const RECONNECT_MS = 3000;
const MAX_WAIT_MS = 30_000;

export const isFinished = (run: Run) => run.status === "succeeded" || run.status === "failed";

/** Splits server-sent events, as the API writes them, out of chunks that can end anywhere. */
export function createSseParser() {
  let rest = "";
  return (chunk: string): RunStreamMessage[] => {
    const blocks = (rest + chunk).split("\n\n");
    rest = blocks.pop() ?? "";
    return blocks.flatMap((block) => {
      const data = block.split("\n").find((line) => line.startsWith("data: "));
      if (!data) return [];
      let json: unknown;
      try {
        json = JSON.parse(data.slice("data: ".length));
      } catch {
        return [];
      }
      const message = RunStreamMessageSchema.safeParse(json);
      return message.success ? [message.data] : [];
    });
  };
}

export interface FollowOptions {
  /** Opens the stream after the event with this id. */
  open: (lastEventId: string | undefined, signal: AbortSignal) => Promise<Response>;
  onMessages: (messages: RunStreamMessage[]) => void;
  /** Whether messages are arriving now. */
  onConnection: (connected: boolean) => void;
  signal: AbortSignal;
  wait?: (ms: number) => Promise<void>;
  /** Spreads the reconnects of many tabs apart. */
  random?: () => number;
}

/**
 * Follows a run until it has finished or the signal aborts, resuming after a dropped stream.
 * Rejects when trying again can't help: signed out, or no such run.
 */
export async function followRun({
  open,
  onMessages,
  onConnection,
  signal,
  wait = (ms) => new Promise((done) => setTimeout(done, ms)),
  random = Math.random,
}: FollowOptions): Promise<void> {
  let lastId: string | undefined;
  let failures = 0;
  while (!signal.aborted) {
    // Only new events count as progress: every connection starts with the run itself.
    const before = lastId;
    let asked = 0;
    try {
      const response = await open(lastId, signal);
      const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
      if (!reader) throw new Error("The response has no body");
      const parse = createSseParser();
      onConnection(true);
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        const messages = parse(chunk.value);
        if (messages.length === 0) continue;
        for (const message of messages) {
          if (message.type !== "run") lastId = message.id;
        }
        onMessages(messages);
        if (messages.some((m) => m.type === "run" && isFinished(m.run))) {
          await reader.cancel();
          return;
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) throw error;
      if (error instanceof ApiError) {
        asked = (error.retryAfterSeconds ?? 0) * 1000;
        if (error.code === TOO_MANY_STREAMS) asked = MAX_WAIT_MS;
      }
    }
    onConnection(false);
    failures = lastId === before ? failures + 1 : 0;
    const backoff = Math.min(RECONNECT_MS * Math.max(1, failures), MAX_WAIT_MS);
    await wait(Math.max(backoff, asked) * (1 + random() * 0.3));
  }
}
