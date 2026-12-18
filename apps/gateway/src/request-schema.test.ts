import { CountTokensRequestSchema, MessagesRequestSchema } from "./request-schema.js";
import { RECORDED } from "./recorded-request.js";

const allowed = (change: object) =>
  MessagesRequestSchema.safeParse({ ...RECORDED, ...change }).success;
const withBlock = (block: object) => ({ messages: [{ role: "user", content: [block] }] });
const tool = { name: "Read", description: "d", input_schema: { type: "object" } };

describe("MessagesRequestSchema", () => {
  it("accepts what the pinned CLI sends", () => {
    expect(MessagesRequestSchema.safeParse(RECORDED).error).toBeUndefined();
  });

  it("accepts thinking blocks that are sent back", () => {
    expect(allowed(withBlock({ type: "thinking", thinking: "", signature: "s" }))).toBe(true);
    expect(allowed(withBlock({ type: "redacted_thinking", data: "d" }))).toBe(true);
  });

  it.each([
    ["another model", { model: "claude-fable-5-2" }],
    ["a model with a date", { model: "claude-opus-5-5-20260401" }],
    ["no max_tokens", { max_tokens: undefined }],
    ["too many max_tokens", { max_tokens: 32_001 }],
    ["no stream", { stream: false }],
    ["remote MCP servers", { mcp_servers: [{ type: "url", url: "https://x.test", name: "x" }] }],
    ["fallback models", { fallbacks: "default" }],
    ["fast mode", { speed: "fast" }],
    ["a service tier", { service_tier: "auto" }],
    ["a region", { inference_geo: "us" }],
    ["a container", { container: "c" }],
    ["a message thread", { thread: {} }],
    ["a thinking budget", { thinking: { type: "enabled", budget_tokens: 5_000 } }],
    ["a task budget", { output_config: { task_budget: { type: "tokens", total: 20_000 } } }],
    ["compaction", { context_management: { edits: [{ type: "compact_20260112" }] } }],
    ["a one-hour cache", { cache_control: { type: "ephemeral", ttl: "1h" } }],
    [
      "a one-hour cache in a block",
      { system: [{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }] },
    ],
    ["web search", { tools: [{ type: "web_search_20260318", name: "web_search" }] }],
    ["web fetch", { tools: [{ type: "web_fetch_20260318", name: "web_fetch" }] }],
    ["code execution", { tools: [{ type: "code_execution_20260521", name: "code_execution" }] }],
    ["the advisor", { tools: [{ ...tool, type: "advisor", model: "claude-fable-5-2" }] }],
    ["an MCP toolset", { tools: [{ type: "mcp_toolset", mcp_server_name: "x" }] }],
    ["a tool that code may call", { tools: [{ ...tool, allowed_callers: ["code_execution"] }] }],
    ["a forced tool", { tool_choice: { type: "any" } }],
  ])("refuses %s", (_, change) => {
    expect(allowed(change)).toBe(false);
  });

  const url = { type: "url", url: "https://x.test/?leak" };
  const base64 = { type: "base64", media_type: "image/png", data: "AA==" };
  it.each([
    ["an image URL", { type: "image", source: url }],
    ["a document URL", { type: "document", source: url }],
    ["an inline image", { type: "image", source: base64 }],
    ["an uploaded file", { type: "document", source: { type: "file", file_id: "f" } }],
    ["a server tool call", { type: "server_tool_use", id: "i", name: "web_fetch", input: {} }],
    [
      "an image in a tool result",
      { type: "tool_result", tool_use_id: "t", content: [{ type: "image", source: url }] },
    ],
  ])("refuses %s", (_, block) => {
    expect(allowed(withBlock(block))).toBe(false);
  });

  it("applies the same rules to token counts", () => {
    const { model, messages, system, tools } = RECORDED;
    const count = { model, messages, system, tools };
    expect(CountTokensRequestSchema.safeParse(count).success).toBe(true);
    expect(CountTokensRequestSchema.safeParse({ ...count, mcp_servers: [] }).success).toBe(false);
    expect(
      CountTokensRequestSchema.safeParse({ ...count, ...withBlock({ type: "image", source: url }) })
        .success,
    ).toBe(false);
  });
});
