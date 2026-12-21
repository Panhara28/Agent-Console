import type { FindingFixResponse } from "@agent-console/shared";
import { ApiError } from "./api";
import { canStartPlan, changeIsMoving, fixFailure, fixIsMoving, fixView } from "./fix-view";

const plan = (status: string) => ({
  status,
  summary: "s",
  text: "t",
  files: [],
  createdAt: "2026-12-20T00:00:00Z",
});
const view = (over: object) =>
  fixView({ planRun: null, plan: null, implementRun: null, ...over } as FindingFixResponse);

describe("fixView", () => {
  it.each([
    ["nothing yet", {}, "none"],
    ["a plan being written", { planRun: { id: "p", status: "running" } }, "planning"],
    ["a queued plan", { planRun: { id: "p", status: "queued" } }, "planning"],
    ["a plan run that failed", { planRun: { id: "p", status: "failed" } }, "plan_failed"],
    [
      "a plan that waits",
      { planRun: { id: "p", status: "succeeded" }, plan: plan("awaiting_approval") },
      "awaiting_approval",
    ],
    [
      "a rejected plan",
      { planRun: { id: "p", status: "succeeded" }, plan: plan("rejected") },
      "rejected",
    ],
    [
      "an expired plan",
      { planRun: { id: "p", status: "succeeded" }, plan: plan("expired") },
      "expired",
    ],
    [
      "an approved plan that is being carried out",
      {
        planRun: { id: "p", status: "succeeded" },
        plan: plan("approved"),
        implementRun: { id: "i", status: "running" },
      },
      "implementing",
    ],
    [
      "a fix that was carried out",
      {
        planRun: { id: "p", status: "succeeded" },
        plan: plan("approved"),
        implementRun: { id: "i", status: "succeeded" },
      },
      "implemented",
    ],
    [
      "a fix that failed",
      {
        planRun: { id: "p", status: "succeeded" },
        plan: plan("approved"),
        implementRun: { id: "i", status: "failed" },
      },
      "implementation_failed",
    ],
  ])("shows %s", (_, over, kind) => {
    expect(view(over).kind).toBe(kind);
  });

  it("only polls while something runs, and only starts a plan when none is open", () => {
    expect(fixIsMoving({ kind: "planning" })).toBe(true);
    expect(fixIsMoving({ kind: "implementing", runId: "i" })).toBe(true);
    expect(fixIsMoving({ kind: "awaiting_approval" })).toBe(false);
    expect(canStartPlan({ kind: "none" })).toBe(true);
    expect(canStartPlan({ kind: "rejected" })).toBe(true);
    expect(canStartPlan({ kind: "plan_failed" })).toBe(true);
    expect(canStartPlan({ kind: "awaiting_approval" })).toBe(false);
    expect(canStartPlan({ kind: "planning" })).toBe(false);
  });
});

describe("fixFailure", () => {
  it.each([
    ["self_approval_forbidden", /Another approver/],
    ["plan_not_awaiting", /decided already/],
    ["fix_already_active", /already being planned/],
    ["finding_not_open", /isn't open/],
  ])("explains %s", (code, text) => {
    expect(fixFailure(new ApiError(409, code), "approve")).toMatch(text);
  });

  it("explains a role and an off switch, and never repeats the API's text", () => {
    expect(fixFailure(new ApiError(403), "start")).toMatch(/can't start/);
    expect(fixFailure(new ApiError(403), "reject")).toMatch(/can't decide/);
    expect(fixFailure(new ApiError(503), "start")).toMatch(/jobs are off/);
    const hostile = new ApiError(500, undefined, undefined, { message: "<b>secret</b>" });
    expect(fixFailure(hostile, "approve")).not.toContain("secret");
    expect(fixFailure(new Error("x"), "start")).toMatch(/Try again/);
  });
});

describe("changeIsMoving", () => {
  const change = (pullRequest: object | null, publishError: string | null = null) =>
    ({ summary: "s", files: [], publishError, pullRequest }) as never;
  const pull = (over: object) => ({
    number: 1,
    url: "https://github.com/o/r/pull/1",
    state: "open",
    draft: true,
    ciStatus: "success",
    headChanged: false,
    ...over,
  });

  it("moves until the pull request is open and CI has answered", () => {
    expect(changeIsMoving(null)).toBe(false);
    expect(changeIsMoving(change(null))).toBe(true);
    expect(changeIsMoving(change(pull({ ciStatus: "pending" })))).toBe(true);
    expect(changeIsMoving(change(pull({ ciStatus: "none" })))).toBe(true);
    expect(changeIsMoving(change(pull({ state: "closed", ciStatus: "none" })))).toBe(false);
    expect(changeIsMoving(change(pull({ ciStatus: "success" })))).toBe(false);
    expect(changeIsMoving(change(pull({ ciStatus: "failure" })))).toBe(false);
    expect(changeIsMoving(change(pull({ state: "merged", ciStatus: "pending" })))).toBe(false);
    expect(changeIsMoving(change(null, "github_refused"))).toBe(false);
  });

  it("keeps a finished fix polling only while its change moves", () => {
    const done = { kind: "implemented", runId: "i" } as const;
    expect(fixIsMoving(done, change(null))).toBe(true);
    expect(fixIsMoving(done, change(pull({ ciStatus: "success" })))).toBe(false);
    expect(fixIsMoving({ kind: "awaiting_approval" }, change(null))).toBe(false);
  });
});
