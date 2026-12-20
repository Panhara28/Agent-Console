import { BrokerJobQuerySchema, SandboxChangeMessageSchema, SandboxInputSchema } from "./sandbox";

const commitSha = "a".repeat(40);
const finding = {
  severity: "high",
  category: "injection",
  file: "a.ts",
  line: 1,
  title: "t",
  exploitScenario: "e",
  fix: "f",
};

describe("SandboxInputSchema", () => {
  it("takes a finding, and nothing else added", () => {
    expect(SandboxInputSchema.safeParse({ commitSha, entries: [], finding }).success).toBe(true);
    expect(SandboxInputSchema.safeParse({ commitSha, entries: [] }).success).toBe(true);
    expect(SandboxInputSchema.safeParse({ commitSha, entries: [], extra: 1 }).success).toBe(false);
  });

  it("holds the finding to the finding schema", () => {
    const bad = { ...finding, severity: "urgent" };
    expect(SandboxInputSchema.safeParse({ commitSha, entries: [], finding: bad }).success).toBe(
      false,
    );
  });
});

describe("BrokerJobQuerySchema", () => {
  const query = { maxTurns: "20", maxCostUsd: "1", timeLimitSeconds: "600" };

  it.each(["security_review", "explain_finding", "plan_fix", "implement_fix"])(
    "accepts %s",
    (type) => {
      expect(BrokerJobQuerySchema.safeParse({ type, ...query }).success).toBe(true);
    },
  );

  it("refuses any other type", () => {
    expect(BrokerJobQuerySchema.safeParse({ type: "merge_pull_request", ...query }).success).toBe(
      false,
    );
  });
});

describe("SandboxInputSchema's plan", () => {
  const plan = { summary: "s", text: "t", files: ["a.ts"] };

  it("takes an approved plan, held to the plan schema", () => {
    expect(SandboxInputSchema.safeParse({ commitSha, entries: [], finding, plan }).success).toBe(
      true,
    );
    const bad = { ...plan, files: ["../a.ts"] };
    expect(
      SandboxInputSchema.safeParse({ commitSha, entries: [], finding, plan: bad }).success,
    ).toBe(false);
  });
});

describe("SandboxChangeMessageSchema", () => {
  const file = { path: "a.ts", action: "modify", mode: "100644", content: "x" };

  it.each([
    { type: "change_file", file },
    { type: "change_end", summary: "s", files: 1 },
    { type: "change_refused", reason: "no" },
  ])("accepts %j", (message) => {
    expect(SandboxChangeMessageSchema.safeParse(message).success).toBe(true);
  });

  it.each([
    { type: "change_file", file: { ...file, path: ".github/x.yml" } },
    { type: "change_file", file: { ...file, content: undefined } },
    { type: "change_file", file, more: 1 },
    { type: "change_end", summary: "", files: 1 },
    { type: "change_end", summary: "s", files: 0 },
    { type: "change_end", summary: "s", files: 21 },
    { type: "change_refused", reason: "x".repeat(301) },
    { type: "result" },
  ])("refuses %j", (message) => {
    expect(SandboxChangeMessageSchema.safeParse(message).success).toBe(false);
  });
});
