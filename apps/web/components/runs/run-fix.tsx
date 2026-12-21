"use client";

import { useQuery } from "@tanstack/react-query";
import { RunFixResponseSchema } from "@agent-console/shared";
import { ChangeCard, PlanText } from "@/components/findings/fix-parts";
import { api } from "@/lib/api";
import { changeIsMoving } from "@/lib/fix-view";

const POLL_MS = 3000;

/** The plan of a fix run, and what the fix made and where its pull request stands. */
export function RunFix({ runId }: Readonly<{ runId: string }>) {
  const query = useQuery({
    queryKey: ["run-fix", runId],
    queryFn: () => api.get(`/runs/${runId}/fix`, RunFixResponseSchema),
    refetchInterval: (state) =>
      changeIsMoving(state.state.data?.change ?? null) ? POLL_MS : false,
  });
  if (query.isPending) return <p className="text-xs text-muted-foreground">Loading…</p>;
  if (query.isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Couldn&apos;t load the fix.
      </p>
    );
  }
  const { plan, change } = query.data;
  return (
    <div>
      {plan ? (
        <>
          <p className="mb-1 text-xs text-muted-foreground">
            Plan: {plan.status.replace("_", " ")}
          </p>
          <PlanText plan={plan} />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">There is no plan yet.</p>
      )}
      {change && <ChangeCard change={change} />}
    </div>
  );
}
