import type { SandboxChangeMessage } from "@agent-console/shared";
import { assembleChange } from "./change-lines.js";

const file = (path: string, content = "x") =>
  JSON.stringify({
    type: "change_file",
    file: { path, action: "modify", mode: "100644", content },
  } satisfies SandboxChangeMessage);
const end = (files: number, summary = "s") =>
  JSON.stringify({ type: "change_end", summary, files } satisfies SandboxChangeMessage);
const refused = JSON.stringify({ type: "change_refused", reason: "no" });

describe("assembleChange", () => {
  it("builds a change set from its files and the end line", () => {
    expect(assembleChange([file("a.ts"), file("b.ts"), end(2)])).toEqual({
      ok: true,
      changeSet: {
        summary: "s",
        files: [
          { path: "a.ts", action: "modify", mode: "100644", content: "x" },
          { path: "b.ts", action: "modify", mode: "100644", content: "x" },
        ],
      },
    });
  });

  it("takes a refusal that stands alone", () => {
    expect(assembleChange([refused])).toEqual({ ok: false, reason: "no" });
  });

  it.each([
    ["nothing", []],
    ["files without an end", [file("a.ts")]],
    ["an end without files", [end(1)]],
    ["an end that counts wrong", [file("a.ts"), end(2)]],
    ["a line after the end", [file("a.ts"), end(1), file("b.ts")]],
    ["a second end", [file("a.ts"), end(1), end(1)]],
    ["a refusal after a file", [file("a.ts"), refused]],
    ["a refusal and another line", [refused, refused]],
    ["a line that isn't JSON", ["nope"]],
    ["a line of another type", [JSON.stringify({ type: "assistant" })]],
    ["a file of a protected path", [file(".github/x.yml"), end(1)]],
    ["a path twice, in another case", [file("a.ts"), file("A.ts"), end(2)]],
    ["too many files", [...Array.from({ length: 21 }, (_, i) => file(`f${i}.ts`)), end(21)]],
  ])("refuses %s", (_, lines) => {
    expect(assembleChange(lines)).toBeNull();
  });
});
