import { z } from "zod";
import { MAX_OUTPUT_TOKENS, MODELS } from "./policy.js";

// Everything a request may contain. All objects are strict: an unknown field, tool type or content
// block is refused, because it could reach the internet through Anthropic's servers, name another
// model or change the price. Shapes were recorded from the pinned CLI (docs/plans/phase-3.md).

/** Without a one-hour `ttl`: it has another price. */
const cacheControl = z
  .object({ type: z.literal("ephemeral"), ttl: z.literal("5m").optional() })
  .strict();

const text = z
  .object({
    type: z.literal("text"),
    text: z.string(),
    cache_control: cacheControl.optional(),
    citations: z.null().optional(),
  })
  .strict();

const jsonObject = z.record(z.string(), z.unknown());

const block = z.discriminatedUnion("type", [
  text,
  z.object({ type: z.literal("thinking"), thinking: z.string(), signature: z.string() }).strict(),
  z.object({ type: z.literal("redacted_thinking"), data: z.string() }).strict(),
  z
    .object({
      type: z.literal("tool_use"),
      id: z.string(),
      name: z.string(),
      input: jsonObject,
      caller: z
        .object({ type: z.literal("direct") })
        .strict()
        .optional(),
      cache_control: cacheControl.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("tool_result"),
      tool_use_id: z.string(),
      // Text only: a small image or document can cost many tokens.
      content: z.union([z.string(), z.array(text)]).optional(),
      is_error: z.boolean().optional(),
      cache_control: cacheControl.optional(),
    })
    .strict(),
]);

const outputConfig = z
  .object({ effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional() })
  .strict();

const message = z
  .object({
    role: z.enum(["user", "assistant", "system"]),
    content: z.union([z.string(), z.array(block)]),
    output_config: outputConfig.optional(),
  })
  .strict();

/** A tool that the CLI runs itself. Server tools and MCP toolsets have another `type`. */
const tool = z
  .object({
    type: z.literal("custom").optional(),
    name: z.string(),
    description: z.string().optional(),
    input_schema: jsonObject,
    cache_control: cacheControl.optional(),
    defer_loading: z.boolean().optional(),
    eager_input_streaming: z.boolean().optional(),
    strict: z.boolean().optional(),
  })
  .strict();

const common = {
  model: z.enum(MODELS),
  messages: z.array(message).min(1),
  system: z.union([z.string(), z.array(text)]).optional(),
  tools: z.array(tool).optional(),
  tool_choice: z
    .object({
      type: z.enum(["auto", "none"]),
      disable_parallel_tool_use: z.boolean().optional(),
    })
    .strict()
    .optional(),
  thinking: z
    .object({
      type: z.literal("adaptive"),
      display: z.enum(["omitted", "summarized", "updates"]).optional(),
    })
    .strict()
    .optional(),
  output_config: outputConfig.optional(),
  // Not compaction: it runs the model once more.
  context_management: z
    .object({
      edits: z.array(
        z
          .object({
            type: z.literal("clear_thinking_20251015"),
            keep: z
              .union([
                z.literal("all"),
                z.object({ type: z.literal("thinking_turns"), value: z.number().int() }).strict(),
              ])
              .optional(),
          })
          .strict(),
      ),
    })
    .strict()
    .optional(),
};

export const MessagesRequestSchema = z
  .object({
    ...common,
    max_tokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS),
    stream: z.literal(true),
    metadata: z.object({ user_id: z.string().nullish() }).strict().optional(),
  })
  .strict();
export type MessagesRequest = z.infer<typeof MessagesRequestSchema>;

export const CountTokensRequestSchema = z.object(common).strict();
export type CountTokensRequest = z.infer<typeof CountTokensRequestSchema>;
