/**
 * The shape of a request of Claude Code 2.1.348 with the sandbox's flags, recorded 2026-12-16
 * against a fake API. Texts and ids are replaced. For tests only.
 */
const cache_control = { type: "ephemeral" };
const schema = { type: "object", properties: {} };
export const RECORDED = {
  model: "claude-opus-5-5",
  messages: [
    { role: "user", content: "Review the repo" },
    { role: "system", content: "# Environment", output_config: { effort: "medium" } },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "Agent", input: { prompt: "look" } }],
    },
    {
      role: "user",
      content: [
        {
          tool_use_id: "toolu_1",
          type: "tool_result",
          content: [{ type: "text", text: "Async agent launched successfully." }],
        },
      ],
    },
    {
      role: "user",
      content: [{ tool_use_id: "toolu_2", type: "tool_result", content: "1\tconst q = 1;" }],
    },
    {
      role: "system",
      content: [{ type: "text", text: "USD budget: $0.0005/$5", cache_control }],
    },
  ],
  system: [
    { type: "text", text: "header" },
    { type: "text", text: "You are Claude Code", cache_control },
    { type: "text", text: "You are a reviewer", cache_control },
  ],
  tools: [
    { name: "Agent", description: "d", input_schema: schema },
    {
      name: "DeferredToolPlaceholder",
      description: "d",
      input_schema: schema,
      defer_loading: true,
    },
    { name: "Read", description: "d", input_schema: schema },
  ],
  metadata: { user_id: '{"device_id":"DEVICE","session_id":"SESSION"}' },
  max_tokens: 32_000,
  thinking: { type: "adaptive", display: "updates" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  output_config: { effort: "medium" },
  stream: true,
};
