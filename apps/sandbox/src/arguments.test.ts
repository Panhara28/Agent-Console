import { inputFitsJob, parseArguments } from "./arguments.js";

describe("parseArguments", () => {
  const ok = ["--type", "security_review", "--max-turns", "60", "--max-budget-usd", "5"];

  it("reads the broker's arguments, in any order", () => {
    const expected = { type: "security_review", maxTurns: 60, maxBudgetUsd: 5 };
    expect(parseArguments(ok)).toEqual(expected);
    expect(parseArguments([...ok.slice(4), ...ok.slice(0, 4)])).toEqual(expected);
  });

  it("reads an explain_finding job", () => {
    expect(parseArguments(["--type", "explain_finding", ...ok.slice(2)])).toMatchObject({
      type: "explain_finding",
    });
  });

  it("reads a plan_fix job", () => {
    expect(parseArguments(["--type", "plan_fix", ...ok.slice(2)])).toMatchObject({
      type: "plan_fix",
    });
  });

  it("reads an implement_fix job", () => {
    expect(parseArguments(["--type", "implement_fix", ...ok.slice(2)])).toMatchObject({
      type: "implement_fix",
    });
  });

  it.each([
    ["nothing", []],
    ["an extra flag", [...ok, "--dangerously-skip-permissions", "x"]],
    [
      "a flag twice",
      ["--type", "security_review", "--type", "security_review", "--max-turns", "1"],
    ],
    ["an unknown flag", ["--type", "security_review", "--max-turns", "1", "--settings", "x"]],
    ["an unknown type", ["--type", "merge_pull_request", ...ok.slice(2)]],
    ["too many turns", [...ok.slice(0, 2), "--max-turns", "61", ...ok.slice(4)]],
    ["too high a budget", [...ok.slice(0, 4), "--max-budget-usd", "5.01"]],
    ["a budget that isn't a number", [...ok.slice(0, 4), "--max-budget-usd", "five"]],
  ])("refuses %s", (_, argv) => {
    expect(() => parseArguments(argv)).toThrow("Unexpected arguments");
  });
});

describe("inputFitsJob", () => {
  it.each([
    ["security_review", false, false, true],
    ["security_review", true, false, false],
    ["security_review", false, true, false],
    ["explain_finding", true, false, true],
    ["explain_finding", false, false, false],
    ["explain_finding", true, true, false],
    ["plan_fix", true, false, true],
    ["plan_fix", false, false, false],
    ["plan_fix", true, true, false],
    ["implement_fix", true, true, true],
    ["implement_fix", true, false, false],
    ["implement_fix", false, true, false],
    ["implement_fix", false, false, false],
  ] as const)("%s with a finding %s and a plan %s: %s", (type, finding, plan, fits) => {
    expect(inputFitsJob(type, { finding, plan })).toBe(fits);
  });
});
