"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  IGNORE_REASON_MAX_LENGTH,
  IGNORE_REASON_MIN_LENGTH,
  IgnoreFindingRequestSchema,
} from "@agent-console/shared";
import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";

function failure(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) return "It is no longer open.";
  if (error instanceof ApiError && error.status === 403) return "Your role can't ignore findings.";
  return "Couldn't ignore the finding. Try again.";
}

export function IgnoreForm({
  findingId,
  onClose,
}: Readonly<{ findingId: string; onClose: () => void }>) {
  const id = useId();
  const queryClient = useQueryClient();
  const [invalid, setInvalid] = useState(false);
  const ignore = useMutation({
    mutationFn: (reason: string) => api.post(`/findings/${findingId}/ignore`, { reason }),
    // Also after a refusal: the finding may have changed.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["findings"] }),
        queryClient.invalidateQueries({ queryKey: ["runs"] }),
      ]),
    onSuccess: onClose,
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = IgnoreFindingRequestSchema.safeParse(
      Object.fromEntries(new FormData(event.currentTarget)),
    );
    setInvalid(!request.success);
    if (request.success) ignore.mutate(request.data.reason);
  }

  return (
    <form method="post" onSubmit={submit} className="mt-3 flex flex-col gap-2">
      <Label htmlFor={id}>Why is it safe to ignore? This is kept in the audit log.</Label>
      <textarea
        id={id}
        name="reason"
        required
        maxLength={IGNORE_REASON_MAX_LENGTH}
        rows={3}
        className="rounded-lg border bg-background/60 p-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
      />
      {(invalid || ignore.isError) && (
        <p role="alert" className="text-sm text-destructive">
          {invalid
            ? `Give a reason of at least ${IGNORE_REASON_MIN_LENGTH} characters.`
            : failure(ignore.error)}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" variant="destructive" disabled={ignore.isPending}>
          Ignore finding
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
