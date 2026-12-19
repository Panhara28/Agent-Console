"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { FindingPageSchema } from "@agent-console/shared";
import { ListState } from "@/components/list-state";
import { SeverityBadge } from "@/components/severity-badge";
import { UntrustedText } from "@/components/untrusted-text";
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
        <article key={finding.id} className="overflow-hidden rounded-lg border p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <SeverityBadge severity={finding.severity} />
            <h3 className="font-medium">
              <UntrustedText text={finding.title} />
            </h3>
          </div>
          <p className="mt-1 font-mono text-xs text-muted-foreground">
            <UntrustedText text={finding.file} />
            {finding.line !== null && `:${finding.line}`}
          </p>
          <dl className="mt-2 grid gap-2">
            <div>
              <dt className="text-xs text-muted-foreground">How it could be exploited</dt>
              <dd>
                <UntrustedText text={finding.exploitScenario} />
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Fix</dt>
              <dd>
                <UntrustedText text={finding.fix} />
              </dd>
            </div>
          </dl>
        </article>
      ))}
      <ListState query={query} count={findings.length} empty="No findings." />
    </div>
  );
}
