import { visible } from "@/lib/untrusted";

describe("visible", () => {
  it("shows direction, zero-width and control characters as escapes", () => {
    expect(visible("a\u202Eb\u200Bc\u001Bd\u{E0041}")).toBe(
      "a⟨U+202E⟩b⟨U+200B⟩c⟨U+001B⟩d⟨U+E0041⟩",
    );
  });

  it("shows variation selectors, filler letters and stacked marks", () => {
    expect(visible("a\uFE01\u3164 \u26A0\uFE0F\uFE0F")).toBe(
      "a⟨U+FE01⟩⟨U+3164⟩ \u26A0\uFE0F⟨U+FE0F⟩",
    );
    expect(visible(`e${"\u0301".repeat(6)}`)).toBe(`e${"\u0301".repeat(4)}⟨U+0301⟩⟨U+0301⟩`);
  });

  it("keeps line breaks, tabs and ordinary text in any script", () => {
    expect(visible("ជំរាបសួរ <b>\r\n\tok\rx")).toBe("ជំរាបសួរ <b>\n\tok⟨U+000D⟩x");
  });
});
