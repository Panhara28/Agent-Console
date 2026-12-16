import { type CiResult, ciStatus } from "./ci-status";

const check = (over: Partial<CiResult> = {}): CiResult => ({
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
    const running = check({ status: "in_progress", conclusion: null });
    expect(ciStatus([check(), running])).toBe("pending");
    expect(ciStatus([check({ conclusion: "failure" }), running])).toBe("failure");
  });
});
