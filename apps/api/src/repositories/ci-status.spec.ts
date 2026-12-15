import { type CiCheckRow, ciStatus } from "./ci-status";

const check = (over: Partial<CiCheckRow> = {}): CiCheckRow => ({
  source: "workflow_run",
  externalId: 1n,
  producerId: 1n,
  event: "pull_request",
  status: "completed",
  conclusion: "success",
  ...over,
});

describe("ciStatus", () => {
  it("is none when nothing has reported", () => {
    expect(ciStatus([])).toBe("none");
  });

  it.each([
    ["success", "success"],
    ["neutral", "success"],
    ["skipped", "success"],
    ["failure", "failure"],
    ["cancelled", "failure"],
    ["timed_out", "failure"],
    ["action_required", "failure"],
    ["something_new", "failure"],
    [null, "failure"],
  ])("completed with %s is %s", (conclusion, expected) => {
    expect(ciStatus([check({ conclusion })])).toBe(expected);
  });

  it("is pending while anything runs, unless something failed", () => {
    const running = check({ producerId: 2n, status: "in_progress", conclusion: null });
    expect(ciStatus([check(), running])).toBe("pending");
    expect(ciStatus([check({ conclusion: "failure" }), running])).toBe("failure");
  });

  it("counts only the newest run of a workflow, in any order", () => {
    const old = check({ externalId: 9n, conclusion: "failure" });
    const fresh = check({ externalId: 10n });
    expect(ciStatus([old, fresh])).toBe("success");
    expect(ciStatus([fresh, old])).toBe("success");
  });

  it("keeps triggers, workflows and apps apart", () => {
    const failed = check({ externalId: 1n, conclusion: "failure" });
    const newer = { externalId: 2n };
    expect(ciStatus([failed, check({ ...newer, event: "push" })])).toBe("failure");
    expect(ciStatus([failed, check({ ...newer, producerId: 2n })])).toBe("failure");
    expect(ciStatus([failed, check({ ...newer, source: "check_suite" })])).toBe("failure");
  });
});
