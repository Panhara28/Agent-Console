import {
  ApprovePlanRequestSchema,
  ChangeEditSchema,
  ChangeFilesSchema,
  ChangeSetSchema,
  changePathProblem,
  FixPlanResultSchema,
  ImplementResultSchema,
  MAX_CHANGE_FILE_BYTES,
  MAX_CHANGE_FILES,
  RejectPlanRequestSchema,
} from "./fixes";

describe("changePathProblem", () => {
  it.each(["a.ts", "src/app/main.ts", "docs/.github-notes.md", "dir/.gitignore", "a b/c d.txt"])(
    "accepts %s",
    (path) => {
      expect(changePathProblem(path)).toBeNull();
    },
  );

  it.each([
    ["an empty path", ""],
    ["an absolute path", "/etc/passwd"],
    ["a .. segment", "src/../../etc/passwd"],
    ["a leading ..", "../x"],
    ["a . segment", "src/./a.ts"],
    ["an empty segment", "src//a.ts"],
    ["a trailing slash", "src/"],
    ["a backslash", "src\\a.ts"],
    ["a newline", "a\nb.ts"],
    ["a NUL", "a\u0000b.ts"],
    ["a bidi override", "a\u202Eb.ts"],
    ["an Arabic letter mark", "a\u061Cb.ts"],
    ["a hangul filler that looks like nothing", "src/auth\u3164.ts"],
    ["a variation selector", "a\ufe0fb.ts"],
    ["a soft hyphen", "a\u00adb.ts"],
    ["a git lookalike with an ignorable character", ".g\u206Ait/config"],
    ["a no-break space", "a\u00a0b.ts"],
    ["a trailing dot (Windows)", "CLAUDE.md."],
    ["a trailing space (Windows)", ".claude /x"],
    ["a colon (an NTFS stream)", "CLAUDE.md:x"],
    ["an 8.3 short name", "CLAUDE~1.MD"],
    ["a nested .claude directory", "pkg/web/.claude/settings.json"],
    ["nested .claude skills", "pkg/.claude/skills/x/SKILL.md"],
    ["a nested .mcp.json", "pkg/.mcp.json"],
    ["CLAUDE.local.md anywhere", "pkg/CLAUDE.local.md"],
    ["AGENTS.md", "AGENTS.md"],
    ["a nested .gitattributes", "src/.gitattributes"],
    ["a nested .gitmodules", "src/.gitmodules"],
    ["editor tasks", ".vscode/tasks.json"],
    ["a nested devcontainer", "pkg/.devcontainer/devcontainer.json"],
    [".cursor rules", ".cursor/rules/x.mdc"],
    ["a line separator", "a\u2028b.ts"],
    ["a decomposed é (not NFC)", "cafe\u0301.ts"],
    ["a .git directory", ".git/config"],
    ["a nested .GIT directory", "sub/.GIT/hooks/pre-commit"],
    ["workflows", ".github/workflows/ci.yml"],
    ["workflows in mixed case", ".GitHub/Workflows/ci.yml"],
    ["any .github file", ".github/CODEOWNERS"],
    [".claude settings", ".claude/settings.json"],
    ["CLAUDE.md at the root", "CLAUDE.md"],
    ["a nested claude.md in any case", "pkg/Claude.MD"],
    [".gitmodules", ".gitmodules"],
    [".gitattributes", ".GitAttributes"],
    [".mcp.json", ".mcp.json"],
    ["a long s in a protected name", ".mcp.j\u017fon"],
    ["a long s in a protected folder", ".v\u017fcode/settings.json"],
    ["the Kelvin sign in a protected name", "\u212a/.gitmodules"],
    ["a lock file", "web/pnpm-lock.yaml"],
    ["package-lock.json", "package-lock.json"],
    [".npmrc", "pkg/.npmrc"],
    ["a git hook folder", ".husky/pre-commit"],
    ["a path over 1,024 bytes", `${"a/".repeat(600)}x`],
  ])("refuses %s", (_, path) => {
    expect(changePathProblem(path)).not.toBeNull();
  });
});

describe("FixPlanResultSchema, against text that hides things", () => {
  const plan = (over: object) => ({ summary: "s", text: "t", files: ["a.ts"], ...over });

  it("takes line breaks and tabs in the text", () => {
    expect(FixPlanResultSchema.safeParse(plan({ text: "one\n\ttwo\r\nthree" })).success).toBe(true);
  });

  it.each([
    ["a bidi override in the text", { text: "safe \u202Egnp.ts" }],
    ["an isolate in the summary", { summary: "x\u2066y" }],
    ["a NUL in the text", { text: "a\u0000b" }],
    ["an escape character", { text: "a\u001bb" }],
    ["a zero-width space in the text", { text: "pass\u200bword" }],
    ["a line separator in the summary", { summary: "a\u2028b" }],
    ["a word joiner in the text", { text: "a\u2060b" }],
    ["a byte order mark in the text", { text: "a\ufeffb" }],
    ["a denied path in the files", { files: [".github/workflows/ci.yml"] }],
    ["a traversal in the files", { files: ["../../etc/passwd"] }],
    ["a bidi path in the files", { files: ["src/a\u202Eb.ts"] }],
    ["too many files", { files: Array.from({ length: 51 }, (_, i) => `f${i}.ts`) }],
  ])("refuses %s", (_, over) => {
    expect(FixPlanResultSchema.safeParse(plan(over)).success).toBe(false);
  });
});

describe("ChangeEditSchema", () => {
  it("takes the three kinds, and nothing else added", () => {
    expect(
      ChangeEditSchema.safeParse({ kind: "replace", path: "a.ts", oldText: "a", newText: "b" })
        .success,
    ).toBe(true);
    expect(ChangeEditSchema.safeParse({ kind: "create", path: "n.ts", content: "" }).success).toBe(
      true,
    );
    expect(ChangeEditSchema.safeParse({ kind: "delete", path: "d.ts" }).success).toBe(true);
    expect(ChangeEditSchema.safeParse({ kind: "delete", path: "d.ts", extra: 1 }).success).toBe(
      false,
    );
    expect(ChangeEditSchema.safeParse({ kind: "chmod", path: "d.ts" }).success).toBe(false);
  });

  it("refuses a hostile path, an empty oldText and text with a NUL", () => {
    expect(ChangeEditSchema.safeParse({ kind: "delete", path: "../x" }).success).toBe(false);
    expect(
      ChangeEditSchema.safeParse({ kind: "replace", path: "a", oldText: "", newText: "b" }).success,
    ).toBe(false);
    expect(
      ChangeEditSchema.safeParse({ kind: "create", path: "a", content: "x\u0000y" }).success,
    ).toBe(false);
  });
});

describe("ImplementResultSchema and FixPlanResultSchema", () => {
  it("need at least one edit, and a text", () => {
    expect(ImplementResultSchema.safeParse({ summary: "s", edits: [] }).success).toBe(false);
    expect(FixPlanResultSchema.safeParse({ summary: "s", text: "", files: [] }).success).toBe(
      false,
    );
    expect(
      FixPlanResultSchema.safeParse({ summary: "s", text: "t", files: ["a.ts"] }).success,
    ).toBe(true);
  });
});

describe("ChangeSetSchema", () => {
  const file = (path: string, over: object = {}) => ({
    path,
    action: "modify" as const,
    mode: "100644" as const,
    content: "x",
    ...over,
  });

  it("takes a change set", () => {
    const set = {
      summary: "s",
      files: [file("a.ts"), file("b.ts", { action: "delete", content: undefined })],
    };
    expect(ChangeSetSchema.safeParse(set).success).toBe(true);
  });

  it.each([
    ["a delete with content", [file("a.ts", { action: "delete" })]],
    ["a modify without content", [file("a.ts", { content: undefined })]],
    ["a path twice", [file("a.ts"), file("a.ts")]],
    ["a path twice in another case", [file("a.ts"), file("A.TS")]],
    ["a bad mode", [file("a.ts", { mode: "120000" })]],
    ["a denied path", [file(".github/workflows/x.yml")]],
    ["no files", []],
    ["too many files", Array.from({ length: MAX_CHANGE_FILES + 1 }, (_, i) => file(`f${i}.ts`))],
    ["a file over 256 KB", [file("a.ts", { content: "x".repeat(MAX_CHANGE_FILE_BYTES + 1) })]],
    [
      "more than 1 MB in all",
      Array.from({ length: 5 }, (_, i) =>
        file(`f${i}.ts`, { content: "x".repeat(MAX_CHANGE_FILE_BYTES) }),
      ),
    ],
  ])("refuses %s", (_, files) => {
    expect(ChangeSetSchema.safeParse({ summary: "s", files }).success).toBe(false);
  });
});

describe("the approval bodies", () => {
  it("take only their own fields", () => {
    expect(ApprovePlanRequestSchema.safeParse({}).success).toBe(true);
    expect(ApprovePlanRequestSchema.safeParse({ comment: "ok" }).success).toBe(true);
    expect(ApprovePlanRequestSchema.safeParse({ comment: "ok", role: "admin" }).success).toBe(
      false,
    );
  });

  it("need a reason to reject, of at least 10 characters once trimmed", () => {
    expect(RejectPlanRequestSchema.safeParse({}).success).toBe(false);
    expect(RejectPlanRequestSchema.safeParse({ reason: "  short   " }).success).toBe(false);
    expect(RejectPlanRequestSchema.safeParse({ reason: "  this is a real reason  " }).success).toBe(
      true,
    );
  });
});

describe("ChangeFilesSchema", () => {
  const f = (path: string, content = "x") => ({
    path,
    action: "create" as const,
    mode: "100644" as const,
    content,
  });
  it("refuses a path twice, whatever its case, and too much text", () => {
    expect(ChangeFilesSchema.safeParse([f("a.ts"), f("b.ts")]).success).toBe(true);
    expect(ChangeFilesSchema.safeParse([f("a.ts"), f("A.TS")]).success).toBe(false);
    const big = ["a", "b", "c", "d", "e"].map((n) => f(`${n}.txt`, "x".repeat(250_000)));
    expect(ChangeFilesSchema.safeParse(big).success).toBe(false);
    expect(ChangeFilesSchema.safeParse([]).success).toBe(false);
  });
});

describe("ImplementResultSchema's added text", () => {
  const edit = { kind: "replace", path: "a.ts", oldText: "a", newText: "b" };

  it.each([
    ["a right-to-left override in new text", { ...edit, newText: "x\u202ey" }],
    ["a zero-width space in new text", { ...edit, newText: "x\u200by" }],
    ["a control character in a new file", { kind: "create", path: "n.ts", content: "x\u0001y" }],
  ])("refuses %s", (_, change) => {
    expect(ImplementResultSchema.safeParse({ summary: "s", edits: [change] }).success).toBe(false);
  });

  it("accepts tabs and line breaks, and old text that has such characters", () => {
    const ok = [{ ...edit, oldText: "a\u202e", newText: "b\t\r\n" }];
    expect(ImplementResultSchema.safeParse({ summary: "s", edits: ok }).success).toBe(true);
  });
});
