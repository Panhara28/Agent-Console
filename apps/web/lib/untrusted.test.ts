import { visible } from "@/lib/untrusted";

describe("visible", () => {
  it("shows direction, zero-width and control characters as escapes", () => {
    expect(visible("a\u202Eb\u200Bc\u001Bd\u{E0041}")).toBe(
      "a⟨U+202E⟩b⟨U+200B⟩c⟨U+001B⟩d⟨U+E0041⟩",
    );
  });

  it("keeps line breaks, tabs and ordinary text in any script", () => {
    expect(visible("ជំរាបសួរ <b>\r\n\tok\rx")).toBe("ជំរាបសួរ <b>\n\tok⟨U+000D⟩x");
  });
});
