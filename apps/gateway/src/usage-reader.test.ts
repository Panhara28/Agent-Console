import { STREAM, sse } from "./test-support.js";
import { UsageReader } from "./usage-reader.js";

const read = (text: string, size = Infinity) => {
  const reader = new UsageReader();
  const bytes = new TextEncoder().encode(text);
  for (let i = 0; i < bytes.length; i += size) reader.push(bytes.subarray(i, i + size));
  return reader.result();
};
const { start, text, delta, stop } = STREAM;
const expected = { input: 1_000, cacheWrite: 2_000, cacheRead: 10_000, output: 500 };

describe("UsageReader", () => {
  it("reads the totals, however the stream is cut", () => {
    for (const size of [1, 7, 100, Infinity]) {
      expect(read(start + text + delta + stop, size)).toEqual(expected);
    }
    expect(read((start + delta + stop).replaceAll("\n", "\r\n"))).toEqual(expected);
  });

  it.each([
    ["cut off", start + text],
    ["without the last event", start + delta],
    ["without final counts", start + stop],
    ["without a start", delta + stop],
    ["without an input count", sse("message_start", { message: { usage: {} } }) + delta + stop],
    ["without an output count", start + sse("message_delta", { usage: {} }) + stop],
    ["with an error", start + text + sse("error", { error: {} })],
    [
      "with counts that make no sense",
      start + sse("message_delta", { usage: { output_tokens: -1 } }) + stop,
    ],
  ])("gives no result for a stream %s", (_, stream) => {
    expect(read(stream)).toBeNull();
  });

  it("isn't fooled by counts inside the model's text", () => {
    const fake = JSON.stringify(sse("message_delta", { usage: { output_tokens: 9 } }));
    const tricky = sse("content_block_delta", { delta: { type: "text_delta", text: fake } });
    expect(read(start + tricky)).toBeNull();
    expect(read(start + tricky + delta + stop)).toEqual(expected);
  });
});
