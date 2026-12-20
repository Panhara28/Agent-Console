"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ApprovePlanRequestSchema,
  FIX_COMMENT_MAX_LENGTH,
  FIX_REASON_MIN_LENGTH,
  FindingFixResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  isApproverRole,
  isOperatorRole,
  RejectPlanRequestSchema,
} from "@agent-console/shared";
import Link from "next/link";
import { useId, useRef, useState, type FormEvent } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { UntrustedText } from "@/components/untrusted-text";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { canStartPlan, fixFailure, fixIsMoving, fixView } from "@/lib/fix-view";
import { isUnsettled, sendWithRetry } from "@/lib/idempotent";

const POLL_MS = 3000;

/**
 * The fix of one finding: the plan an agent wrote (all of it untrusted text), and the decision that
 * an approver makes before anything is written. Nothing is merged by this flow: it ends at a draft
 * pull request that a person reviews on GitHub.
 */
export function FixPanel({ findingId }: Readonly<{ findingId: string }>) {
  const { role } = useUser();
  const queryClient = useQueryClient();
  const queryKey = ["fix", findingId];
  const query = useQuery({
    queryKey,
    queryFn: () => api.get(`/findings/${findingId}/fix`, FindingFixResponseSchema),
    refetchInterval: (state) =>
      state.state.data && fixIsMoving(fixView(state.state.data)) ? POLL_MS : false,
  });
  // The finding's status and the run lists change with a fix.
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey }),
      queryClient.invalidateQueries({ queryKey: ["findings"] }),
      queryClient.invalidateQueries({ queryKey: ["runs"] }),
    ]);

  // Kept while a start's fate is unknown, so that trying again can't start a second plan.
  const key = useRef<string>(undefined);
  const start = useMutation({
    mutationFn: async () => {
      key.current ??= crypto.randomUUID();
      const sent = key.current;
      try {
        await sendWithRetry(() =>
          api.post(`/findings/${findingId}/fix`, {}, { [IDEMPOTENCY_KEY_HEADER]: sent }),
        );
      } catch (error) {
        if (!isUnsettled(error)) key.current = undefined;
        throw error;
      }
      key.current = undefined;
    },
    // Also after a refusal: a plan may be running already.
    onSettled: refresh,
  });

  if (query.isPending) return <p className="mt-3 text-xs text-muted-foreground">Loading…</p>;
  if (query.isError) {
    return (
      <p role="alert" className="mt-3 text-sm text-destructive">
        Couldn&apos;t load the fix.
      </p>
    );
  }
  const { planRun, plan } = query.data;
  const view = fixView(query.data);
  const canStart = isOperatorRole(role);

  return (
    <section aria-label="Fix" className="mt-3 rounded-md border bg-muted/30 p-3">
      {view.kind === "none" && (
        <p className="text-sm text-muted-foreground">
          An agent will read the code and write a plan. Nothing is changed until an approver
          approves the plan, and the result is a draft pull request for you to review: nothing is
          merged for you.
        </p>
      )}
      {view.kind === "planning" && (
        <p role="status">Writing a plan… this can take a few minutes.</p>
      )}
      {view.kind === "plan_failed" && (
        <p role="status" className="text-sm text-muted-foreground">
          The last plan didn&apos;t finish.
        </p>
      )}
      {plan && (
        <div className="mb-3">
          <p className="text-xs text-muted-foreground">
            {formatDateTime(plan.createdAt)} · An AI&apos;s plan: read it before you rely on it.
          </p>
          <p className="mt-1 font-medium">
            <UntrustedText text={plan.summary} />
          </p>
          <p className="mt-1">
            <UntrustedText text={plan.text} />
          </p>
          {plan.files.length > 0 && (
            <>
              <p className="mt-2 text-xs text-muted-foreground">
                Files it expects to change (a hint: the fix may change others, and the pull request
                flags them)
              </p>
              <ul className="font-mono text-xs">
                {plan.files.map((file, index) => (
                  <li key={`${index}:${file}`}>
                    <UntrustedText text={file} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {view.kind === "awaiting_approval" && planRun && (
        <Decision planRunId={planRun.id} canDecide={isApproverRole(role)} onDecided={refresh} />
      )}
      {view.kind === "rejected" && (
        <p role="status" className="text-sm text-muted-foreground">
          The plan was rejected. Nothing was changed.
        </p>
      )}
      {view.kind === "expired" && (
        <p role="status" className="text-sm text-muted-foreground">
          The plan wasn&apos;t decided in time and expired. Nothing was changed.
        </p>
      )}
      {view.kind === "implementing" && (
        <p role="status">
          The plan was approved. The fix is being written…{" "}
          <Link className="underline underline-offset-4" href={`/runs/${view.runId}`}>
            Follow the run
          </Link>
        </p>
      )}
      {view.kind === "implemented" && (
        <p role="status">
          The fix was written. The pull request, when it opens, is a draft for you to review.{" "}
          <Link className="underline underline-offset-4" href={`/runs/${view.runId}`}>
            See the run
          </Link>
        </p>
      )}
      {view.kind === "implementation_failed" && (
        <p role="status" className="text-sm text-muted-foreground">
          The fix didn&apos;t come about, so the finding is open again.{" "}
          <Link className="underline underline-offset-4" href={`/runs/${view.runId}`}>
            See the run
          </Link>
        </p>
      )}
      {start.isError && (
        <p role="alert" className="text-sm text-destructive">
          {fixFailure(start.error, "start")}
        </p>
      )}
      {canStartPlan(view) && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!canStart || start.isPending}
            onClick={() => start.mutate()}
          >
            {view.kind === "none" ? "Write a plan" : "Write a new plan"}
          </Button>
          {!canStart && (
            <span className="text-xs text-muted-foreground">
              Only operators, approvers and admins can start one.
            </span>
          )}
        </div>
      )}
    </section>
  );
}

/** Approve or reject: only approvers can; the API refuses the person who asked for the plan. */
function Decision({
  planRunId,
  canDecide,
  onDecided,
}: Readonly<{ planRunId: string; canDecide: boolean; onDecided: () => Promise<unknown> }>) {
  const id = useId();
  const [choice, setChoice] = useState<"approve" | "reject">();
  const [invalid, setInvalid] = useState(false);
  const decide = useMutation({
    mutationFn: ({ what, body }: { what: "approve" | "reject"; body: object }) =>
      api.post(`/runs/${planRunId}/fix/${what}`, body),
    // Also after a refusal: the plan may have been decided meanwhile.
    onSettled: onDecided,
  });

  if (!canDecide) {
    return (
      <p className="text-sm text-muted-foreground">
        Waiting for an approver. Only approvers and admins can decide.
      </p>
    );
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!choice) return;
    const text = String(new FormData(event.currentTarget).get("text") ?? "");
    const request =
      choice === "approve"
        ? ApprovePlanRequestSchema.safeParse(text === "" ? {} : { comment: text })
        : RejectPlanRequestSchema.safeParse({ reason: text });
    setInvalid(!request.success);
    if (request.success) decide.mutate({ what: choice, body: request.data });
  }

  return (
    <form method="post" onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant={choice === "approve" ? "default" : "outline"}
          aria-pressed={choice === "approve"}
          onClick={() => setChoice("approve")}
        >
          Approve plan
        </Button>
        <Button
          type="button"
          size="sm"
          variant={choice === "reject" ? "destructive" : "outline"}
          aria-pressed={choice === "reject"}
          onClick={() => setChoice("reject")}
        >
          Reject plan
        </Button>
      </div>
      {choice && (
        <>
          <Label htmlFor={id}>
            {choice === "approve"
              ? "A comment (optional). It is kept in the audit log."
              : `Why? At least ${FIX_REASON_MIN_LENGTH} characters. It is kept in the audit log.`}
          </Label>
          <textarea
            id={id}
            name="text"
            maxLength={FIX_COMMENT_MAX_LENGTH}
            rows={3}
            className="rounded-lg border bg-background/60 p-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          />
          {(invalid || decide.isError) && (
            <p role="alert" className="text-sm text-destructive">
              {invalid
                ? choice === "reject"
                  ? `Give a reason of at least ${FIX_REASON_MIN_LENGTH} characters.`
                  : "The comment can't hold control or direction characters."
                : fixFailure(decide.error, choice)}
            </p>
          )}
          <div>
            <Button
              type="submit"
              size="sm"
              variant={choice === "approve" ? "default" : "destructive"}
              disabled={decide.isPending}
            >
              {choice === "approve" ? "Approve and write the fix" : "Reject the plan"}
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
