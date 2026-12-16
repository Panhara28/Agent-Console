import { createHash } from "node:crypto";
import type { AgentFinding } from "@agent-console/shared";

const normalize = (text: string) => text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Gives every finding of a job a fingerprint that stays the same in a later run. The line isn't
 * part of it, because lines move when a file changes. Findings that differ only by line are
 * numbered from the top of the file, so none is lost. Exact repeats are dropped.
 */
export function fingerprintFindings(
  findings: readonly AgentFinding[],
): { finding: AgentFinding; fingerprint: string }[] {
  const groups = new Map<string, Map<number, AgentFinding>>();
  for (const finding of findings) {
    const key = JSON.stringify([
      normalize(finding.category),
      finding.file.normalize("NFC"),
      normalize(finding.title),
    ]);
    const byLine = groups.get(key) ?? new Map<number, AgentFinding>();
    groups.set(key, byLine);
    const line = finding.line ?? 0;
    if (!byLine.has(line)) byLine.set(line, finding);
  }
  return [...groups].flatMap(([key, byLine]) =>
    [...byLine]
      .sort(([a], [b]) => a - b)
      .map(([, finding], index) => ({
        finding,
        fingerprint: createHash("sha256").update(`${key}#${index}`, "utf8").digest("hex"),
      })),
  );
}
