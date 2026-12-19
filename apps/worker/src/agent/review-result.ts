import {
  type AgentFinding,
  type ExplanationResult,
  ExplanationResultSchema,
  ReviewResultSchema,
} from "@agent-console/shared";

/**
 * The findings in the agent's final answer: exactly one ```json block that matches the schema.
 * Null for anything else. The answer is never repaired or guessed at.
 */
export function parseReviewResult(answer: string): AgentFinding[] | null {
  const result = ReviewResultSchema.safeParse(parseOnlyBlock(answer));
  return result.success ? result.data.findings : null;
}

/** The verdict and text in an explanation's final answer, on the same terms. */
export function parseExplanationResult(answer: string): ExplanationResult | null {
  const result = ExplanationResultSchema.safeParse(parseOnlyBlock(answer));
  return result.success ? result.data : null;
}

function parseOnlyBlock(answer: string): unknown {
  const block = onlyJsonBlock(answer);
  if (block === null) return null;
  try {
    return JSON.parse(block);
  } catch {
    return null;
  }
}

/** Line by line, so the time it takes grows only with the length of a hostile answer. */
function onlyJsonBlock(answer: string): string | null {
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
