import { BrokerJobQuerySchema, SandboxInputSchema } from "./sandbox";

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

  it.each(["security_review", "explain_finding", "plan_fix"])("accepts %s", (type) => {
    expect(BrokerJobQuerySchema.safeParse({ type, ...query }).success).toBe(true);
  });

  it("refuses any other type", () => {
    expect(BrokerJobQuerySchema.safeParse({ type: "implement_fix", ...query }).success).toBe(false);
  });
});
