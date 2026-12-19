"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import {
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FindingPageSchema,
  type FindingSeverity,
  type FindingStatus,
} from "@agent-console/shared";
import Link from "next/link";
import { useState } from "react";
import { FilterSelect } from "@/components/filter-select";
import { FindingCard } from "@/components/findings/finding-card";
import { ListState } from "@/components/list-state";
import { Card, CardContent } from "@/components/ui/card";
import { api } from "@/lib/api";
import { useRepositories } from "@/lib/queries";
import { search } from "@/lib/search";

export function FindingList() {
  const [severity, setSeverity] = useState<FindingSeverity>();
  const [status, setStatus] = useState<FindingStatus>();
  const query = useInfiniteQuery({
    queryKey: ["findings", { severity, status }],
    queryFn: ({ pageParam }) =>
      api.get(`/findings${search({ severity, status, cursor: pageParam })}`, FindingPageSchema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const findings = query.data?.pages.flatMap((page) => page.items) ?? [];
  // Names come from the first page of repositories; a card without one still links to its run.
  const repositories = useRepositories().data?.pages.flatMap((page) => page.items) ?? [];
  const names = new Map(repositories.map((r) => [r.id, `${r.owner}/${r.name}`]));

  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <FilterSelect
            label="Severity"
            options={FINDING_SEVERITIES}
            value={severity}
            onChange={setSeverity}
          />
          <FilterSelect
            label="Status"
            options={FINDING_STATUSES}
            value={status}
            onChange={setStatus}
          />
        </div>
        {findings.map((finding) => (
          <FindingCard
            key={finding.id}
            finding={finding}
            context={
              <>
                {names.get(finding.repositoryId)}{" "}
                <Link className="underline underline-offset-4" href={`/runs/${finding.runId}`}>
                  View run
                </Link>
              </>
            }
          />
        ))}
        <ListState query={query} count={findings.length} empty="No findings match." />
      </CardContent>
    </Card>
  );
}
