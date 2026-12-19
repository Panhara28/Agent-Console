// Text from the agent or the reviewed repository can hide or reorder what a reader sees:
// control and format characters, variation selectors and blank "filler" letters (U+FE0F alone is
// left, because ordinary emoji use it), and marks stacked until they paint over other text.
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{FE00}-\u{FE0E}\u{E0100}-\u{E01EF}\u115F\u1160\u3164\uFFA0]|(?<=\uFE0F)\uFE0F|(?<=\p{M}{4})\p{M}/gu;

/** Those characters as visible escapes. Line breaks and tabs stay. */
export function visible(text: string): string {
  return text.replaceAll("\r\n", "\n").replace(HIDDEN, (char) => {
    if (char === "\n" || char === "\t") return char;
    const code = char.codePointAt(0) ?? 0;
    return `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
  });
}
