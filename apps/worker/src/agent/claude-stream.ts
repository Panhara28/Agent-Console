import { type JobUsage, MAX_LOG_TEXT_LENGTH } from "@agent-console/shared";
import { z } from "zod";
import { cutText } from "../text.js";
import { type AgentEvent, type AgentResult, NO_USAGE } from "./agent-runner.js";

/** One line can hold a whole file that the agent read. */
export const MAX_LINE_LENGTH = 16 * 1024 * 1024;
/** For the whole run. A review of 60 turns stays far below this. */
export const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_BLOCKS = 1_000;
const MAX_TOOL_TEXT = 300;
/** Texts that may still turn out to be the answer. An honest answer is one or two. */
const MAX_HELD = 100;
const MAX_INT = 2_147_483_647;

const tokens = z.number().int().min(0).max(MAX_INT);
const TokensSchema = z.object({
  input_tokens: tokens.default(0),
  cache_creation_input_tokens: tokens.nullish(),
  cache_read_input_tokens: tokens.nullish(),
  output_tokens: tokens.default(0),
});

// The lines that matter, and only the fields that are used. The CLI adds fields and line types
// between versions, so other ones are ignored. A known line with a bad field is not.
const LineSchema = z.object({ type: z.string().max(100) });
const AssistantSchema = z.object({
  message: z.object({
    id: z.string().min(1).max(200),
    content: z.array(z.object({ type: z.string().max(100) }).loose()).max(MAX_BLOCKS),
    usage: TokensSchema,
  }),
});
const TextSchema = z.object({ text: z.string() });
const ToolUseSchema = z.object({ name: z.string().max(200), input: z.unknown() });
const ResultSchema = z.object({
  subtype: z.string().regex(/^[a-z_]{1,64}$/),
  is_error: z.boolean(),
  num_turns: z.number().int().min(0).max(1_000_000),
  total_cost_usd: z.number().min(0).max(99_999),
  usage: TokensSchema,
  result: z.string().optional(),
});

/** The stream broke its format. The messages are our own words. */
class StreamError extends Error {}

function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new StreamError(`The agent's output has an invalid ${what}`);
  return result.data;
}

/**
 * Reads what `claude -p --output-format stream-json --verbose` prints. Everything in it is
 * untrusted: it comes out of the sandbox.
 *
 * The answer itself is returned, not logged: viewers see the log, but not an answer that turns out
 * to be invalid. What the agent says counts as its answer unless a tool call or another tool
 * result follows, so a text is logged only then, or when the run ends without an answer.
 */
export async function* readClaudeStream(
  output: AsyncIterable<Uint8Array>,
): AsyncGenerator<AgentEvent, AgentResult, void> {
  const count = new UsageCounter();
  let result: z.infer<typeof ResultSchema> | undefined;
  const held: AgentEvent[] = [];
  try {
    for await (const line of readLines(output)) {
      if (line.trim() === "") continue;
      const json = parseJson(line);
      const { type } = parse(LineSchema, json, "line");
      if (type === "result") {
        // Subagents in the background can make the CLI print a result for each part of the run.
        // Only the last one, after the process has ended, is the run's result.
        result = parse(ResultSchema, json, "result");
      } else if (type === "assistant") {
        const { message } = parse(AssistantSchema, json, "message");
        for (const event of describe(message.content)) {
          if (event.source === "agent") {
            held.push(event);
            if (held.length > MAX_HELD) yield* held.splice(0, 1);
          } else {
            yield* held.splice(0);
            yield event;
          }
        }
        count.add(message.id, message.usage);
        yield { type: "usage", usage: count.total() };
      } else if (type === "user") {
        // What tools return is the repository's content, so it isn't logged.
        yield* held.splice(0);
      }
    }
  } catch (err) {
    if (!(err instanceof StreamError)) throw err;
    yield* held;
    return { outcome: "failed", detail: err.message, usage: count.total() };
  }
  if (result?.subtype === "success" && !result.is_error && result.result !== undefined) {
    return { outcome: "completed", text: result.result, usage: count.total(result) };
  }
  yield* held;
  if (!result) {
    const detail = "The agent stopped without a result";
    return { outcome: "failed", detail, usage: count.total() };
  }
  const usage = count.total(result);
  if (result.subtype === "error_max_turns") return { outcome: "turn_limit", usage };
  if (result.subtype === "error_max_budget_usd") return { outcome: "cost_limit", usage };
  return {
    outcome: "failed",
    detail: `The agent ended with an error (${result.subtype})`,
    usage,
  };
}

function* describe(
  content: readonly { type: string }[],
): Generator<Extract<AgentEvent, { type: "log" }>> {
  for (const block of content) {
    if (block.type === "text") {
      const { text } = parse(TextSchema, block, "text");
      if (text.trim() !== "") {
        yield { type: "log", source: "agent", text: cutText(text, MAX_LOG_TEXT_LENGTH) };
      }
    } else if (block.type === "tool_use") {
      const { name, input } = parse(ToolUseSchema, block, "tool call");
      const text = `${name} ${JSON.stringify(input) ?? ""}`;
      yield {
        type: "log",
        source: "tool",
        text: text.length > MAX_TOOL_TEXT ? `${cutText(text, MAX_TOOL_TEXT)}…` : text,
      };
    }
  }
}

/**
 * Counts every call to the model, including the subagents' calls, which the CLI's own
 * `--max-turns` and `num_turns` leave out.
 */
class UsageCounter {
  private readonly messages = new Map<string, z.infer<typeof TokensSchema>>();

  /** The CLI prints one line per content block, so a message can come several times. */
  add(messageId: string, usage: z.infer<typeof TokensSchema>): void {
    this.messages.set(messageId, usage);
  }

  /** The larger of our count and the CLI's. Its cost is known only at the end. */
  total(result?: z.infer<typeof ResultSchema>): JobUsage {
    const seen = [...this.messages.values()];
    const input = seen.reduce((sum, usage) => sum + allInput(usage), 0);
    const output = seen.reduce((sum, usage) => sum + usage.output_tokens, 0);
    if (!result) return { ...NO_USAGE, turns: seen.length, ...clamp(input, output) };
    return {
      turns: Math.max(seen.length, result.num_turns),
      ...clamp(
        Math.max(input, allInput(result.usage)),
        Math.max(output, result.usage.output_tokens),
      ),
      costUsd: result.total_cost_usd,
    };
  }
}

const allInput = (usage: z.infer<typeof TokensSchema>) =>
  usage.input_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);
const clamp = (inputTokens: number, outputTokens: number) => ({
  inputTokens: Math.min(inputTokens, MAX_INT),
  outputTokens: Math.min(outputTokens, MAX_INT),
});

async function* readLines(output: AsyncIterable<Uint8Array>): AsyncGenerator<string, void, void> {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  let length = 0;
  let received = 0;
  for await (const chunk of output) {
    received += chunk.byteLength;
    if (received > MAX_OUTPUT_BYTES) throw new StreamError("The agent's output is too large");
    const text = decoder.decode(chunk, { stream: true });
    let from = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", from)) {
      parts.push(text.slice(from, end));
      yield parts.join("");
      parts = [];
      length = 0;
      from = end + 1;
    }
    parts.push(text.slice(from));
    length += text.length - from;
    if (length > MAX_LINE_LENGTH) throw new StreamError("The agent's output has an endless line");
  }
  parts.push(decoder.decode());
  yield parts.join("");
}

function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    throw new StreamError("The agent's output has a line that isn't JSON");
  }
}
