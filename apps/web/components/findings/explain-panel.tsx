"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  EXPLANATION_ALREADY_ACTIVE,
  FindingExplanationResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  isOperatorRole,
  REVIEW_LIMIT_REACHED,
} from "@agent-console/shared";
import { useRef } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { Button } from "@/components/ui/button";
import { UntrustedText } from "@/components/untrusted-text";
import { api, ApiError } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { isUnsettled, sendWithRetry } from "@/lib/idempotent";

const POLL_MS = 3000;

const VERDICTS = {
  yes: "Exploitable",
  no: "Not exploitable",
  unsure: "Can't tell from the code",
} as const;

function failure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === EXPLANATION_ALREADY_ACTIVE) return "An explanation is already running.";
    // The API's own wording names the limit that was reached.
    const limit = error.code === REVIEW_LIMIT_REACHED && error.body;
    if (limit && typeof limit === "object" && "message" in limit) return String(limit.message);
    // A refusal the API explains in its own words, such as a disabled repository or a review
    // whose commit isn't known.
    if (error.status === 409 && error.body && typeof error.body === "object") {
      const { message } = error.body as { message?: unknown };
      if (typeof message === "string") return message;
    }
    if (error.status === 503) return "Agent jobs are off.";
    if (error.status === 403) return "Your role can't start explanations.";
  }
  return "Couldn't start the explanation. Try again.";
}

/** The latest explanation of one finding, and the button that asks for a new one. */
export function ExplainPanel({ findingId }: Readonly<{ findingId: string }>) {
  const { role } = useUser();
  const queryClient = useQueryClient();
  const queryKey = ["explanation", findingId];
  const query = useQuery({
    queryKey,
    queryFn: () => api.get(`/findings/${findingId}/explanation`, FindingExplanationResponseSchema),
    refetchInterval: (state) => {
      const status = state.state.data?.run?.status;
      return status === "queued" || status === "running" ? POLL_MS : false;
    },
  });
  // Kept while a start's fate is unknown, so that trying again can't start a second explanation.
  const key = useRef<string>(undefined);
  const start = useMutation({
    mutationFn: async () => {
      key.current ??= crypto.randomUUID();
      const sent = key.current;
      try {
        await sendWithRetry(() =>
          api.post(`/findings/${findingId}/explain`, {}, { [IDEMPOTENCY_KEY_HEADER]: sent }),
        );
      } catch (error) {
        if (!isUnsettled(error)) key.current = undefined;
        throw error;
      }
      key.current = undefined;
    },
    // Also after a refusal: an explanation may be running already.
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });

  if (query.isPending) return <p className="mt-3 text-xs text-muted-foreground">Loading…</p>;
  if (query.isError) {
    return (
      <p role="alert" className="mt-3 text-sm text-destructive">
        Couldn&apos;t load the explanation.
      </p>
    );
  }
  const { explanation, run } = query.data;
  const active = run?.status === "queued" || run?.status === "running";
  const failed = run !== null && !active && run.status !== "succeeded";
  const canStart = isOperatorRole(role);

  return (
    <section aria-label="Explanation" className="mt-3 rounded-md border bg-muted/30 p-3">
      {explanation && (
        <div className="mb-3">
          <p className="text-xs text-muted-foreground">
            {VERDICTS[explanation.exploitable]} · {formatDateTime(explanation.createdAt)} · An
            AI&apos;s opinion: check it before you rely on it.
          </p>
          <p className="mt-1">
            <UntrustedText text={explanation.text} />
          </p>
        </div>
      )}
      {active && <p role="status">Explaining… this can take a few minutes.</p>}
      {failed && !active && (
        <p role="status" className="text-sm text-muted-foreground">
          The last explanation didn&apos;t finish ({run.status}).
        </p>
      )}
      {!explanation && !run && (
        <p className="text-sm text-muted-foreground">It hasn&apos;t been explained yet.</p>
      )}
      {start.isError && (
        <p role="alert" className="text-sm text-destructive">
          {failure(start.error)}
        </p>
      )}
      <Button
        size="sm"
        variant="outline"
        className="mt-2"
        disabled={!canStart || active || start.isPending}
        onClick={() => start.mutate()}
      >
        {explanation ? "Explain again" : "Start explanation"}
      </Button>
      {!canStart && (
        <span className="ml-2 text-xs text-muted-foreground">
          Only operators, approvers and admins can start one.
        </span>
      )}
    </section>
  );
}
