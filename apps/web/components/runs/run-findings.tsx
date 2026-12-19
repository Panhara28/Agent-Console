"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { FindingPageSchema } from "@agent-console/shared";
import { FindingCard } from "@/components/findings/finding-card";
import { ListState } from "@/components/list-state";
import { api } from "@/lib/api";

/** The stored results of a run that succeeded. */
export function RunFindings({ runId }: Readonly<{ runId: string }>) {
  const query = useInfiniteQuery({
    queryKey: ["runs", runId, "findings"],
    queryFn: ({ pageParam }) =>
      api.get(
        `/runs/${runId}/findings${pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : ""}`,
        FindingPageSchema,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const findings = query.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="flex flex-col gap-3">
      {findings.map((finding) => (
        <FindingCard key={finding.id} finding={finding} />
      ))}
      <ListState query={query} count={findings.length} empty="No findings." />
    </div>
  );
}
