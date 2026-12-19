"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  IDEMPOTENCY_KEY_HEADER,
  isOperatorRole,
  type RepositorySummary,
  REVIEW_ALREADY_ACTIVE,
  REVIEW_LIMIT_REACHED,
} from "@agent-console/shared";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { ListState } from "@/components/list-state";
import { ConnectRepository } from "@/components/repositories/connect-repository";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { api, ApiError } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { isUnsettled, sendWithRetry } from "@/lib/idempotent";
import { useRepositories } from "@/lib/queries";

function failure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === REVIEW_ALREADY_ACTIVE) {
      return "This repository already has a review queued or running.";
    }
    // The API's own wording names the limit that was reached.
    const limit = error.code === REVIEW_LIMIT_REACHED && error.body;
    if (limit && typeof limit === "object" && "message" in limit) return String(limit.message);
    if (error.status === 503) return "Agent jobs are off.";
    if (error.status === 403) return "Your role can't start reviews.";
  }
  return "Couldn't start the review. Try again.";
}

export function RepositoryList() {
  const { role } = useUser();
  const router = useRouter();
  const queryClient = useQueryClient();
  const query = useRepositories();
  const repositories = query.data?.pages.flatMap((page) => page.items) ?? [];
  const [confirming, setConfirming] = useState<string>();
  // Kept while a start's fate is unknown, so that trying again can't start a second review.
  const keys = useRef(new Map<string, string>());

  const review = useMutation({
    mutationFn: async (id: string) => {
      const key = keys.current.get(id) ?? crypto.randomUUID();
      keys.current.set(id, key);
      try {
        await sendWithRetry(() =>
          api.post(`/repositories/${id}/security-reviews`, {}, { [IDEMPOTENCY_KEY_HEADER]: key }),
        );
      } catch (error) {
        if (!isUnsettled(error)) keys.current.delete(id);
        throw error;
      }
      keys.current.delete(id);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["runs"] });
      router.push("/runs");
    },
  });
  const disable = useMutation({
    mutationFn: (id: string) => api.post(`/repositories/${id}/disable`),
    onSettled: () => {
      setConfirming(undefined);
      return queryClient.invalidateQueries({ queryKey: ["repositories"] });
    },
  });

  const canStart = isOperatorRole(role);
  const isAdmin = role === "admin";
  const startReason = (repository: RepositorySummary) => {
    if (!canStart) return "Your role can't start reviews";
    return repository.disabledAt ? "The repository is disabled" : undefined;
  };

  return (
    <>
      {isAdmin && <ConnectRepository />}
      {review.isError && (
        <p role="alert" className="text-sm text-destructive">
          {failure(review.error)}
        </p>
      )}
      {disable.isError && (
        <p role="alert" className="text-sm text-destructive">
          Couldn&apos;t disable the repository.
        </p>
      )}
      <Card>
        <CardContent className="flex flex-col gap-3">
          {repositories.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Repository</TableHead>
                  <TableHead>Default branch</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Connected</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {repositories.map((repository) => (
                  <TableRow key={repository.id}>
                    <TableCell className="font-medium">
                      {repository.owner}/{repository.name}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{repository.defaultBranch}</TableCell>
                    <TableCell>
                      <StatusBadge status={repository.disabledAt ? "disabled" : "active"} />
                    </TableCell>
                    <TableCell>{formatDateTime(repository.createdAt)}</TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-2">
                        {isAdmin && !repository.disabledAt && (
                          <Button
                            size="sm"
                            variant={confirming === repository.id ? "destructive" : "ghost"}
                            disabled={disable.isPending}
                            onClick={() =>
                              confirming === repository.id
                                ? disable.mutate(repository.id)
                                : setConfirming(repository.id)
                            }
                          >
                            {confirming === repository.id ? "Confirm disable" : "Disable"}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          disabled={!!startReason(repository) || review.isPending}
                          title={startReason(repository)}
                          onClick={() => review.mutate(repository.id)}
                        >
                          Run security review
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <ListState query={query} count={repositories.length} empty="No repositories yet." />
        </CardContent>
      </Card>
    </>
  );
}
