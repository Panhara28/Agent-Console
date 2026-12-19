import { MAX_FINDINGS_PER_JOB } from "@agent-console/shared";
import { parseExplanationResult, parseReviewResult } from "./review-result.js";

const finding = {
  severity: "high",
  category: "injection",
  file: "src/a.ts",
  line: 7,
  title: "SQL built from input",
  exploitScenario: "```\nnot a fence, because JSON escapes the line break\n```",
  fix: "Use parameters",
};
const fenced = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

describe("parseReviewResult", () => {
  it("reads the one JSON block, with text and other blocks around it", () => {
    const answer = `Done.\n\n\`\`\`ts\nlet a;\n\`\`\`\n${fenced({ findings: [finding] })}\nBye.`;
    expect(parseReviewResult(answer)).toEqual([finding]);
    expect(parseReviewResult(answer.replaceAll("\n", "\r\n"))).toEqual([finding]);
  });

  it("accepts a review that found nothing", () => {
    expect(parseReviewResult(fenced({ findings: [] }))).toEqual([]);
  });

  it.each([
    ["no block", JSON.stringify({ findings: [] })],
    ["an empty answer", ""],
    ["two blocks", `${fenced({ findings: [] })}\n${fenced({ findings: [finding] })}`],
    ["a block without its language", fenced({ findings: [] }).replace("json", "")],
    ["a block that was cut off", fenced({ findings: [finding] }).slice(0, -3)],
    ["broken JSON", "```json\n{ findings: [] }\n```"],
    ["a bare list", fenced([finding])],
    ["an extra field", fenced({ findings: [], verdict: "PASS" })],
    ["an unknown severity", fenced({ findings: [{ ...finding, severity: "HIGH" }] })],
    ["an extra field in a finding", fenced({ findings: [{ ...finding, cvss: 9 }] })],
    ["a missing field", fenced({ findings: [{ ...finding, fix: undefined }] })],
    ["text over the limit", fenced({ findings: [{ ...finding, title: "x".repeat(301) }] })],
    ["too many findings", fenced({ findings: Array(MAX_FINDINGS_PER_JOB + 1).fill(finding) })],
  ])("refuses %s", (_name, answer) => {
    expect(parseReviewResult(answer)).toBeNull();
  });

  it("stays fast on a hostile answer", () => {
    const started = performance.now();
    expect(parseReviewResult("```json\n".repeat(500_000))).toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("parseExplanationResult", () => {
  const block = (value: unknown) => `Reasoning.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

  it("reads the verdict and the text", () => {
    expect(parseExplanationResult(block({ exploitable: "yes", text: "Steps." }))).toEqual({
      exploitable: "yes",
      text: "Steps.",
    });
  });

  it.each([
    ["a review's answer", block({ findings: [] })],
    ["an unknown verdict", block({ exploitable: "maybe", text: "x" })],
    ["an empty text", block({ exploitable: "no", text: "" })],
    ["an extra field", block({ exploitable: "no", text: "x", extra: 1 })],
    [
      "two blocks",
      block({ exploitable: "no", text: "x" }) + block({ exploitable: "yes", text: "y" }),
    ],
    ["no block", "exploitable: yes"],
  ])("refuses %s", (_, answer) => {
    expect(parseExplanationResult(answer)).toBeNull();
  });
});
