"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import {
  RepositoryPageSchema,
  RunPageSchema,
  type RunStatus,
  type Run,
} from "@agent-console/shared";
import { api } from "@/lib/api";

const POLL_MS = 3000;

function search(filters: Record<string, string | undefined>): string {
  const entries = Object.entries(filters).filter((entry): entry is [string, string] => !!entry[1]);
  return entries.length > 0 ? `?${new URLSearchParams(entries)}` : "";
}

export function useRepositories() {
  return useInfiniteQuery({
    queryKey: ["repositories"],
    queryFn: ({ pageParam }) =>
      api.get(`/repositories${search({ cursor: pageParam })}`, RepositoryPageSchema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}

const unfinished = (run: Run) => run.status === "queued" || run.status === "running";

export function useRuns(filters: { repositoryId?: string; status?: RunStatus }) {
  return useInfiniteQuery({
    queryKey: ["runs", filters],
    queryFn: ({ pageParam }) =>
      api.get(`/runs${search({ ...filters, cursor: pageParam })}`, RunPageSchema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    // Keeps the list current while something in it can still change.
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.items.some(unfinished)) ? POLL_MS : false,
  });
}
