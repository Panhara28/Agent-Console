import {
  ImplementResultSchema,
  MAX_SANDBOX_LINE_BYTES,
  parseOnlyBlock,
  type SandboxChangeMessage,
  type SourceEntry,
} from "@agent-console/shared";
import { applyEdits, EditError } from "./apply-edits.js";

/** The answer's text. The edits of a change set hold at most 1 MB, so this is generous. */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

const refused = (reason: string): SandboxChangeMessage[] => [{ type: "change_refused", reason }];

/**
 * What the sandbox says about an implement_fix answer: a file at a time and an end line, or one
 * refusal. The answer is capped before it is parsed, and parsed only as exactly one JSON block.
 */
export async function changeMessages(
  answer: string | undefined,
  root: string,
  entries: readonly SourceEntry[],
): Promise<SandboxChangeMessage[]> {
  if (answer === undefined) return refused("The agent gave no answer to apply");
  if (Buffer.byteLength(answer, "utf8") > MAX_ANSWER_BYTES) {
    return refused("The agent's answer is too large");
  }
  const parsed = ImplementResultSchema.safeParse(parseOnlyBlock(answer));
  if (!parsed.success) {
    return refused("The agent's answer doesn't have one valid JSON block with edits");
  }
  try {
    const set = await applyEdits(root, entries, parsed.data);
    return [
      ...set.files.map((file): SandboxChangeMessage => ({ type: "change_file", file })),
      { type: "change_end", summary: set.summary, files: set.files.length },
    ];
  } catch (err) {
    if (err instanceof EditError) return refused(err.message);
    throw err;
  }
}

/** The lines to write. A file whose line is longer than the broker passes on becomes a refusal. */
export function changeLines(messages: readonly SandboxChangeMessage[]): string[] {
  const lines = messages.map((message) => JSON.stringify(message));
  if (lines.some((line) => Buffer.byteLength(line, "utf8") >= MAX_SANDBOX_LINE_BYTES)) {
    return changeLines(refused("A file of the change is too large to send"));
  }
  return lines;
}
