import { fileURLToPath } from "node:url";
import { inPieces, readRecording, type Recording } from "../../test/replay-runner.js";
import type { AgentEvent, AgentResult } from "./agent-runner.js";
import { MAX_LINE_LENGTH, MAX_OUTPUT_BYTES, readClaudeStream } from "./claude-stream.js";
import { parseReviewResult } from "./review-result.js";

const FIXTURES = fileURLToPath(new URL("../../test/fixtures", import.meta.url));

async function read(output: AsyncIterable<Uint8Array>) {
  const events: AgentEvent[] = [];
  const stream = readClaudeStream(output);
  for (;;) {
    const step = await stream.next();
    if (step.done) return { events, result: step.value };
    events.push(step.value);
  }
}
const replay = async (name: Recording) => read(inPieces(await readRecording(FIXTURES, name)));
const lines = (...values: unknown[]) =>
  read(
    inPieces(
      Buffer.from(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n")),
    ),
  );

const usage = { input_tokens: 10, output_tokens: 1 };
const message = (id: string, content: unknown[] = [], over: object = {}) => ({
  type: "assistant",
  message: { id, content, usage, ...over },
});
const result = (over: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  total_cost_usd: 0.01,
  usage,
  result: "done",
  ...over,
});
const failed = (detail: string) =>
  expect.objectContaining({ outcome: "failed", detail: expect.stringContaining(detail) });

describe("readClaudeStream", () => {
  it("turns a whole run into logs, usage and an answer", async () => {
    const { events, result: end } = await replay("review-success");
    expect(events.filter((event) => event.type === "log").map((event) => event.text)).toEqual([
      "I'll start with the entry point.",
      'Read {"file_path":"/work/source/src/server.js"}',
      expect.stringMatching(/^Agent /),
      expect.stringMatching(/^Grep /),
      "src/db.js builds SQL from input.",
    ]);
    // 5 calls to the model, two of them by the subagent. The CLI's own count says 3.
    expect(end).toMatchObject({ outcome: "completed", usage: { turns: 5, costUsd: 0.0873 } });
    expect(end.outcome === "completed" && parseReviewResult(end.text)).toHaveLength(2);
  });

  it("keeps the answer out of the log, in every part of it", async () => {
    const text = (value: string) => ({ type: "text", text: value });
    const { events, result: end } = await lines(
      message("a", [text("first"), { type: "tool_use", name: "Read", input: {} }]),
      { type: "user" },
      message("b", [text("answer 1")]),
      message("b", [text("answer 2")]),
      result({ result: "answer 2" }),
    );
    expect(end).toMatchObject({ outcome: "completed", text: "answer 2" });
    expect(events.flatMap((e) => (e.type === "log" ? [e.text] : []))).toEqual(["first", "Read {}"]);
  });

  it.each<[string, unknown[]]>([
    ["hits a limit", [result({ subtype: "error_max_turns", result: undefined })]],
    ["stops", []],
    ["breaks its format", ["not json"]],
  ])("logs the last text of a run that %s", async (_name, rest) => {
    const { events } = await lines(message("a", [{ type: "text", text: "so far" }]), ...rest);
    expect(events).toContainEqual({ type: "log", source: "agent", text: "so far" });
  });

  it("never logs what a tool returned, or the agent's thinking", async () => {
    const { events } = await replay("review-success");
    expect(JSON.stringify(events)).not.toContain("repo-content-canary");
    expect(JSON.stringify(events)).not.toContain("Start with the entry point.");
  });

  it.each([
    ["review-max-turns", { outcome: "turn_limit", usage: { turns: 61 } }],
    ["review-max-budget", { outcome: "cost_limit", usage: { costUsd: 5.02 } }],
    ["review-api-error", { outcome: "failed" }],
  ] as [Recording, object][])("understands %s", async (name, expected) => {
    expect((await replay(name)).result).toMatchObject(expected);
  });

  it("keeps characters that are split between two pieces", async () => {
    const { result: end } = await replay("review-no-json");
    expect(end).toMatchObject({ text: "The code looks fine to me. ខ្ញុំ" });
  });

  it("counts a message once, however many lines it has, with its last usage", async () => {
    const { events, result: end } = await lines(
      message("a"),
      message("a", [], { usage: { ...usage, cache_read_input_tokens: 90, output_tokens: 5 } }),
      message("b"),
      result(),
    );
    expect(events.at(-1)).toEqual({
      type: "usage",
      usage: { turns: 2, inputTokens: 110, outputTokens: 6, costUsd: 0 },
    });
    expect(end).toMatchObject({ usage: { turns: 2, inputTokens: 110, costUsd: 0.01 } });
  });

  it("cuts long tool calls, and ignores line types and blocks it doesn't know", async () => {
    const { events, result: end } = await lines(
      { type: "new_kind_of_line", anything: 1 },
      "",
      message("a", [
        { type: "new_kind_of_block" },
        { type: "text", text: "  " },
        { type: "tool_use", name: "Read", input: { file_path: "x".repeat(1_000) } },
      ]),
      result(),
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ source: "tool", text: expect.stringMatching(/^.{300}…$/) });
    expect(end.outcome).toBe("completed");
  });

  it("takes the last result when the CLI prints more than one", async () => {
    const early = result({ result: "partial" });
    expect((await lines(early, message("b"), result({ result: "final" }))).result).toMatchObject({
      outcome: "completed",
      text: "final",
    });
    const failedLast = result({ subtype: "error_during_execution" });
    expect((await lines(early, failedLast)).result).toEqual(failed("error_during_execution"));
  });

  it.each<[string, unknown[], ReturnType<typeof failed>]>([
    ["no output", [], failed("without a result")],
    ["no result", [message("a")], failed("without a result")],
    [
      "text between the lines",
      [message("a"), "Segmentation fault", result()],
      failed("isn't JSON"),
    ],
    ["a line without a type", [{ subtype: "success" }], failed("invalid line")],
    ["a list", [[result()]], failed("invalid line")],
    ["a message without usage", [message("a", [], { usage: undefined })], failed("message")],
    ["a text block without text", [message("a", [{ type: "text" }])], failed("text")],
    ["a negative cost", [result({ total_cost_usd: -1 })], failed("invalid result")],
    ["an endless number", [result({ num_turns: 1e300 })], failed("invalid result")],
    ["an odd subtype", [result({ subtype: "<b>x</b>" })], failed("invalid result")],
    ["a success marked as an error", [result({ is_error: true })], failed("(success)")],
    ["a success without an answer", [result({ result: undefined })], failed("(success)")],
    ["an error", [result({ subtype: "error_during_execution" })], failed("error_during_execution")],
  ])("fails on %s", async (_name, output, expected) => {
    expect((await lines(...output)).result).toEqual<AgentResult>(expected);
  });

  it("stops when the whole output is too large", async () => {
    const line = Buffer.from(`${JSON.stringify({ type: "user", pad: "x".repeat(1024 * 1024) })}\n`);
    let received = 0;
    const { result: end } = await read(
      (async function* () {
        for (;;) {
          received += line.length;
          yield line;
        }
      })(),
    );
    expect(end).toEqual(failed("too large"));
    expect(received).toBeLessThanOrEqual(MAX_OUTPUT_BYTES + line.length);
  });

  it("refuses a message with too many blocks, and cuts a long text", async () => {
    const { result: end } = await lines(message("a", Array(1_001).fill({ type: "x" })), result());
    expect(end).toEqual(failed("message"));
    const { events } = await lines(message("a", [{ type: "text", text: "x".repeat(50_000) }]));
    expect(events).toContainEqual({ type: "log", source: "agent", text: "x".repeat(8_000) });
  });

  it("stops at an endless line", async () => {
    let received = 0;
    const { result: end } = await read(
      (async function* () {
        for (;;) {
          received += 1024 * 1024;
          yield new Uint8Array(1024 * 1024).fill(0x61);
        }
      })(),
    );
    expect(end).toEqual(failed("endless line"));
    expect(received).toBeLessThanOrEqual(MAX_LINE_LENGTH + 2 * 1024 * 1024);
  });
});
