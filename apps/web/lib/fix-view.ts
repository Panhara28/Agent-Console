import {
  FINDING_NOT_OPEN,
  FIX_ALREADY_ACTIVE,
  type FindingFixResponse,
  PLAN_NOT_AWAITING,
  REVIEW_LIMIT_REACHED,
  SELF_APPROVAL_FORBIDDEN,
} from "@agent-console/shared";
import { ApiError } from "@/lib/api";

/** What a finding's fix panel shows, from the API's answer. */
export type FixView =
  | { kind: "none" }
  | { kind: "planning" }
  | { kind: "plan_failed" }
  | { kind: "awaiting_approval" }
  | { kind: "rejected" }
  | { kind: "expired" }
  | { kind: "implementing"; runId: string }
  | { kind: "implementation_failed"; runId: string }
  | { kind: "implemented"; runId: string };

/** Whether the change still moves: no pull request yet, or an open one whose CI isn't settled. */
export function changeIsMoving(change: FindingFixResponse["change"]): boolean {
  return (
    change !== null &&
    change.publishError === null &&
    (change.pullRequest === null ||
      (change.pullRequest.state === "open" &&
        (change.pullRequest.ciStatus === "pending" || change.pullRequest.ciStatus === "none")))
  );
}

const active = (status: string | undefined) => status === "queued" || status === "running";

export function fixView({ planRun, plan, implementRun }: FindingFixResponse): FixView {
  if (!planRun) return { kind: "none" };
  if (active(planRun.status)) return { kind: "planning" };
  if (!plan) return { kind: "plan_failed" };
  switch (plan.status) {
    case "awaiting_approval":
      return { kind: "awaiting_approval" };
    case "rejected":
    case "expired":
      return { kind: plan.status };
    case "approved":
      if (!implementRun) return { kind: "plan_failed" };
      if (active(implementRun.status)) return { kind: "implementing", runId: implementRun.id };
      return implementRun.status === "succeeded"
        ? { kind: "implemented", runId: implementRun.id }
        : { kind: "implementation_failed", runId: implementRun.id };
  }
}

/** Whether the panel should ask the API again soon. */
/** A change that never settles (a repository without CI) is polled for about five minutes. */
export const MAX_POLLS = 100;

export const fixIsMoving = (view: FixView, change: FindingFixResponse["change"] = null) =>
  view.kind === "planning" ||
  view.kind === "implementing" ||
  (view.kind === "implemented" && changeIsMoving(change));

/** Whether Fix it may start a plan now. The API decides for good; this only hides what can't work. */
export const canStartPlan = (view: FixView) =>
  view.kind !== "planning" && view.kind !== "awaiting_approval" && view.kind !== "implementing";

/** The API's refusal in words for the person, or a general one. Never the API's own message. */
export function fixFailure(error: unknown, what: "start" | "approve" | "reject"): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case FIX_ALREADY_ACTIVE:
        return "A fix is already being planned or carried out for this finding.";
      case FINDING_NOT_OPEN:
        return "The finding isn't open any more.";
      case SELF_APPROVAL_FORBIDDEN:
        return "Another approver has to decide: the person who asked for a plan can't approve it.";
      case PLAN_NOT_AWAITING:
        return "The plan was decided already, or it expired.";
      case REVIEW_LIMIT_REACHED: {
        // The API's own wording names the limit that was reached.
        const { body } = error;
        if (
          body &&
          typeof body === "object" &&
          "message" in body &&
          typeof body.message === "string"
        ) {
          return body.message;
        }
        break;
      }
    }
    if (error.status === 503) return "Agent jobs are off.";
    if (error.status === 403) {
      return what === "start"
        ? "Your role can't start a fix."
        : "Your role can't decide on a plan.";
    }
    if (error.status === 409 && what === "start") {
      return "A fix can't be started for this finding now (is its repository enabled?).";
    }
  }
  return what === "start"
    ? "Couldn't start the plan. Try again."
    : "Couldn't record the decision. Try again.";
}
