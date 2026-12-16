import type { AgentFinding } from "@agent-console/shared";
import { fingerprintFindings } from "./fingerprint";

const finding = (over: Partial<AgentFinding> = {}): AgentFinding => ({
  severity: "high",
  category: "Injection",
  file: "src/a.ts",
  line: 10,
  title: "SQL built from input",
  exploitScenario: "x",
  fix: "y",
  ...over,
});
const prints = (...findings: AgentFinding[]) =>
  fingerprintFindings(findings).map((row) => row.fingerprint);

describe("fingerprintFindings", () => {
  it("stays the same when the line, the wording of the fix, spacing or case change", () => {
    const moved = finding({
      line: 99,
      fix: "other",
      title: " sql  built from INPUT",
      severity: "low",
    });
    expect(prints(moved)).toEqual(prints(finding()));
    expect(prints(finding())[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("differs by file (case matters), category and title", () => {
    const all = prints(
      finding(),
      finding({ file: "src/A.ts" }),
      finding({ category: "xss" }),
      finding({ title: "other" }),
    );
    expect(new Set(all).size).toBe(4);
  });

  it("keeps findings that differ only by line, whatever order they come in", () => {
    const [a, b] = [finding({ line: 5 }), finding({ line: 50 })];
    expect(new Set(prints(a, b)).size).toBe(2);
    expect(fingerprintFindings([b, a])).toEqual(fingerprintFindings([a, b]));
  });

  it("drops exact repeats", () => {
    expect(prints(finding(), finding())).toHaveLength(1);
  });
});
