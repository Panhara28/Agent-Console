import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SANDBOX_LINE_BYTES, SandboxChangeMessageSchema } from "@agent-console/shared";
import { changeLines, changeMessages, MAX_ANSWER_BYTES } from "./implement.js";

const block = (value: unknown) => `Done.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

describe("changeMessages", () => {
  let root: string;
  const sha = createHash("sha1").update("blob 6\0x = 1\n").digest("hex");
  const entries = [{ path: "a.ts", kind: "file" as const, sha }];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "impl-"));
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "a.ts"), "x = 1\n");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const edit = { kind: "replace", path: "a.ts", oldText: "1", newText: "2" };

  it("gives a line for each file and an end line", async () => {
    const messages = await changeMessages(block({ summary: "fix", edits: [edit] }), root, entries);
    expect(messages).toEqual([
      {
        type: "change_file",
        file: { path: "a.ts", action: "modify", mode: "100644", content: "x = 2\n" },
      },
      { type: "change_end", summary: "fix", files: 1 },
    ]);
    for (const message of messages) {
      expect(SandboxChangeMessageSchema.safeParse(message).success).toBe(true);
    }
  });

  it.each([
    ["no answer", undefined],
    ["no block", "I changed it."],
    ["two blocks", block({ summary: "a", edits: [edit] }) + block({ summary: "a", edits: [edit] })],
    ["an extra field", block({ summary: "a", edits: [edit], more: 1 })],
    ["no edits", block({ summary: "a", edits: [] })],
    [
      "an edit of a protected path",
      block({ summary: "a", edits: [{ ...edit, path: ".github/x.yml" }] }),
    ],
    ["an edit that doesn't apply", block({ summary: "a", edits: [{ ...edit, oldText: "zzz" }] })],
  ])("refuses %s", async (_, answer) => {
    const messages = await changeMessages(answer, root, entries);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ type: "change_refused" });
  });

  it("refuses an answer over the limit before it parses it", async () => {
    const messages = await changeMessages("x".repeat(MAX_ANSWER_BYTES + 1), root, entries);
    expect(messages).toEqual([
      { type: "change_refused", reason: "The agent's answer is too large" },
    ]);
  });
});

describe("changeLines", () => {
  it("is one JSON line for each message", () => {
    const lines = changeLines([{ type: "change_refused", reason: "no" }]);
    expect(lines).toEqual(['{"type":"change_refused","reason":"no"}']);
  });

  it("refuses a change whose file doesn't fit a line", () => {
    const content = "\u0001".repeat(200 * 1024);
    const lines = changeLines([
      { type: "change_file", file: { path: "a", action: "create", mode: "100644", content } },
      { type: "change_end", summary: "s", files: 1 },
    ]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ type: "change_refused" });
    expect(Buffer.byteLength(lines[0] ?? "")).toBeLessThan(MAX_SANDBOX_LINE_BYTES);
  });
});
