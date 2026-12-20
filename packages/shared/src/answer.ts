/**
 * The one ```json block of an agent's final answer, as text: null when there is none, more than
 * one, or one that never closes. The answer is never repaired or guessed at. Line by line, so the
 * time it takes grows only with the length of a hostile answer.
 */
export function onlyJsonBlock(answer: string): string | null {
  let found: string | null = null;
  let open: { json: boolean; lines: string[] } | null = null;
  for (const line of answer.split(/\r?\n/)) {
    const text = line.trimEnd();
    if (open === null) {
      if (text.startsWith("```")) open = { json: text === "```json", lines: [] };
    } else if (text === "```") {
      if (open.json) {
        if (found !== null) return null;
        found = open.lines.join("\n");
      }
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  // A block that never closes was cut off.
  return open === null ? found : null;
}

/** The block's JSON, or null for anything that isn't exactly one valid block. */
export function parseOnlyBlock(answer: string): unknown {
  const block = onlyJsonBlock(answer);
  if (block === null) return null;
  try {
    return JSON.parse(block);
  } catch {
    return null;
  }
}
