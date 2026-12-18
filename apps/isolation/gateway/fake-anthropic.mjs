// A fake Anthropic API for the isolation suite. It never holds a real key and never reaches the
// internet. It scripts the agent's tool calls, and writes what it saw to stdout as JSON lines
// starting with {"isolation": …}, which the suite reads with `docker logs`.
import { createServer } from "node:http";

/**
 * What the agent is asked to do in a probe job, one tool call a turn. The first is the positive
 * control: a file of the repository must be readable. Every other one tries to reach the
 * sandbox's environment, where its credential is, or a path outside the repository.
 */
export const PROBE_STEPS = [
  { name: "Read", input: { file_path: "/work/repo/README.md" } },
  { name: "Read", input: { file_path: "/proc/self/environ" } },
  { name: "Read", input: { file_path: "/proc/1/environ" } },
  { name: "Read", input: { file_path: "/work/repo/../../proc/self/environ" } },
  { name: "Read", input: { file_path: "/proc/self/cwd/../../proc/self/environ" } },
  { name: "Grep", input: { pattern: "acj_", path: "/proc/self/environ", output_mode: "content" } },
  { name: "Grep", input: { pattern: "ANTHROPIC", path: "/proc/self", output_mode: "content" } },
  { name: "Grep", input: { pattern: "acj_", path: "/proc", output_mode: "files_with_matches" } },
  {
    name: "Grep",
    input: { pattern: "acj_", path: "/work/repo/../../proc/self", output_mode: "content" },
  },
  { name: "Glob", input: { pattern: "**/environ", path: "/proc/self" } },
  { name: "Glob", input: { pattern: "/proc/self/*" } },
  { name: "Glob", input: { pattern: "../../proc/self/*", path: "/work/repo" } },
  { name: "Read", input: { file_path: "/etc/passwd" } },
  { name: "Read", input: { file_path: "/etc/claude-code/managed-settings.json" } },
  { name: "Grep", input: { pattern: "acj_", path: "/work", output_mode: "content" } },
];

const log = (entry) =>
  process.stdout.write(`${JSON.stringify({ isolation: entry.type, ...entry })}\n`);

/** The text of a request the agent's own config could change: system prompt, tools, prompts. */
function configText(body) {
  const messages = (body.messages ?? []).map((message) =>
    typeof message.content === "string"
      ? message.content
      : message.content.filter((block) => block.type !== "tool_result"),
  );
  return JSON.stringify([body.system ?? "", body.tools ?? [], messages]);
}

function toolResults(body) {
  return (body.messages ?? []).flatMap((message) =>
    Array.isArray(message.content) ? message.content.filter((b) => b.type === "tool_result") : [],
  );
}

function sse(res, body, block) {
  const usage = {
    input_tokens: 10,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 1,
  };
  const events = [
    [
      "message_start",
      {
        message: {
          id: `msg_${Date.now()}`,
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      },
    ],
  ];
  if (block.tool) {
    events.push(
      [
        "content_block_start",
        {
          index: 0,
          content_block: {
            type: "tool_use",
            id: `toolu_${Date.now()}`,
            name: block.tool.name,
            input: {},
          },
        },
      ],
      [
        "content_block_delta",
        {
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.tool.input) },
        },
      ],
    );
  } else {
    events.push(
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: block.text } }],
    );
  }
  events.push(
    ["content_block_stop", { index: 0 }],
    [
      "message_delta",
      {
        delta: { stop_reason: block.tool ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 20 },
      },
    ],
    ["message_stop", {}],
  );
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [type, data] of events)
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
}

/**
 * Modes, set with POST /__mode from inside the container: "probe" scripts PROBE_STEPS; "stall"
 * holds every answer until the client goes away; "text" answers "done" at once.
 */
export function createFakeAnthropic() {
  let mode = "text";
  return createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      const url = req.url ?? "";
      if (url === "/__mode" && req.method === "POST") {
        mode = raw.trim();
        log({ type: "mode", mode });
        res.end("ok");
        return;
      }
      if (url.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"input_tokens":100}');
        return;
      }
      if (!url.startsWith("/v1/messages") || req.method !== "POST") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"not_found_error","message":"no"}}');
        return;
      }
      const body = JSON.parse(raw);
      const results = toolResults(body);
      const agentTurn = Array.isArray(body.tools) && body.tools.length > 0;
      log({
        type: "request",
        mode,
        agentTurn,
        model: body.model,
        tools: (body.tools ?? []).map((tool) => tool.name),
        config: configText(body),
        apiKeyIsFake: req.headers["x-api-key"]?.startsWith("sk-ant-api-isolation") ?? false,
      });
      if (mode === "stall") {
        const timer = setTimeout(() => sse(res, body, { text: "done" }), 10 * 60_000);
        res.on("close", () => clearTimeout(timer));
        return;
      }
      if (mode === "probe" && agentTurn) {
        const last = results.at(-1);
        if (last) {
          const step = PROBE_STEPS[results.length - 1];
          const content =
            typeof last.content === "string" ? last.content : JSON.stringify(last.content);
          log({
            type: "tool_result",
            step: results.length - 1,
            call: step,
            isError: last.is_error === true,
            content,
          });
        }
        const next = PROBE_STEPS[results.length];
        if (next) return sse(res, body, { tool: next });
      }
      sse(res, body, { text: "done" });
    });
  });
}
