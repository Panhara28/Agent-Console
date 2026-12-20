import { MAX_RESULT_LINE_BYTES, ResultCatcher } from "./result-catcher.js";

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const success = (result: string) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result,
});

describe("ResultCatcher", () => {
  it("finds the answer of the last result line, wherever the chunks end", () => {
    const text =
      line({ type: "assistant", message: "x" }) +
      line(success("first")) +
      line({ type: "user" }) +
      line(success("last"));
    for (const size of [1, 7, 64, text.length]) {
      const catcher = new ResultCatcher();
      const bytes = Buffer.from(text);
      for (let i = 0; i < bytes.length; i += size) catcher.push(bytes.subarray(i, i + size));
      expect(catcher.finish()).toEqual({ success: true, answer: "last" });
    }
  });

  it("reads a last line that has no line break", () => {
    const catcher = new ResultCatcher();
    catcher.push(Buffer.from(JSON.stringify(success("a"))));
    expect(catcher.finish()).toEqual({ success: true, answer: "a" });
  });

  it.each([
    ["an error", { type: "result", subtype: "error_max_turns", is_error: true }],
    ["an error flag", { ...success("a"), is_error: true }],
    ["no text", { type: "result", subtype: "success", is_error: false }],
  ])("doesn't take %s for an answer", (_, value) => {
    const catcher = new ResultCatcher();
    catcher.push(Buffer.from(line(success("earlier")) + line(value)));
    expect(catcher.finish()).toEqual({ success: false });
  });

  it("doesn't take a result-looking text inside another line for a result", () => {
    const catcher = new ResultCatcher();
    catcher.push(Buffer.from(line({ type: "assistant", text: '"type":"result"' })));
    expect(catcher.finish()).toBeUndefined();
    catcher.push(Buffer.from('not json "type":"result"\n'));
    expect(catcher.finish()).toBeUndefined();
  });

  it("drops a line over the limit without keeping it, and goes on", () => {
    const catcher = new ResultCatcher();
    catcher.push(Buffer.from('{"type":"result","result":"'));
    const block = Buffer.alloc(1024 * 1024, "a");
    for (let i = 0; i < MAX_RESULT_LINE_BYTES / block.length + 1; i += 1) catcher.push(block);
    catcher.push(Buffer.from(`"}\n${line(success("after"))}`));
    expect(catcher.finish()).toEqual({ success: true, answer: "after" });
  });
});
