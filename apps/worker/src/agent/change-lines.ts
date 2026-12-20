import {
  type ChangeFile,
  type ChangeSet,
  ChangeSetSchema,
  MAX_CHANGE_FILES,
  SandboxChangeMessageSchema,
} from "@agent-console/shared";

/** What an implement_fix sandbox made of the agent's edits. */
export type ChangeResult =
  | { ok: true; changeSet: ChangeSet }
  /** The sandbox's own words: why the edits couldn't become a change set. */
  | { ok: false; reason: string };

/**
 * The sandbox's lines after the agent's last one: `change_file` once for each file, then one
 * `change_end` that counts them, or one `change_refused` and nothing else. Null for anything
 * else, and for a set that doesn't pass the change set's own schema: the sandbox is not trusted
 * more than the agent is, and the API checks the set again.
 */
export function assembleChange(lines: readonly string[]): ChangeResult | null {
  if (lines.length === 0 || lines.length > MAX_CHANGE_FILES + 1) return null;
  const files: ChangeFile[] = [];
  for (const [index, line] of lines.entries()) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return null;
    }
    const message = SandboxChangeMessageSchema.safeParse(json);
    if (!message.success) return null;
    const { data } = message;
    const last = index === lines.length - 1;
    if (data.type === "change_refused") {
      return lines.length === 1 ? { ok: false, reason: data.reason } : null;
    }
    if (data.type === "change_file") {
      if (last) return null;
      files.push(data.file);
      continue;
    }
    // The end line: last, and it counts the files before it.
    if (!last || data.files !== files.length) return null;
    const set = ChangeSetSchema.safeParse({ summary: data.summary, files });
    return set.success ? { ok: true, changeSet: set.data } : null;
  }
  return null;
}
