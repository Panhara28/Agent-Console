import { jsonBytes } from "@agent-console/shared";
import { cutText, cutToJsonBytes } from "./text.js";

describe("cutText", () => {
  it("never leaves half a character", () => {
    expect(cutText("ab😀", 3)).toBe("ab�");
    expect(cutText("ab😀", 4)).toBe("ab😀");
    expect(cutText("\uDC00x", 5)).toBe("�x");
  });
});

describe("cutToJsonBytes", () => {
  it("keeps text that fits", () => {
    expect(cutToJsonBytes("hello", 7)).toBe("hello");
  });

  it.each([
    ["ASCII", "a"],
    ["quotes", '"'],
    ["control characters", "\u0000"],
    ["three-byte characters", "ក"],
    ["emoji", "😀"],
  ])("fills the limit with %s, but never passes it", (_name, char) => {
    const cut = cutToJsonBytes(char.repeat(5_000), 1_000);
    expect(jsonBytes(cut)).toBeLessThanOrEqual(1_000);
    expect(jsonBytes(cut)).toBeGreaterThan(990);
  });
});
