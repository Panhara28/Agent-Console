"use client";

import Link from "next/link";
import { PageShell } from "@/components/layout/page-shell";
import { Pipeline } from "@/components/runs/pipeline";
import { RunFindings } from "@/components/runs/run-findings";
import { RunFix } from "@/components/runs/run-fix";
import { RunLog } from "@/components/runs/run-log";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatDateTime, formatUsd, words } from "@/lib/format";
import { isFinished } from "@/lib/run-stream";
import { useRunStream } from "@/lib/use-run-stream";

function Section({ title, children }: Readonly<{ title: string; children: React.ReactNode }>) {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <h2 className="text-sm font-semibold">{title}</h2>
        {children}
      </CardContent>
    </Card>
  );
}

export function RunDetail({ runId }: Readonly<{ runId: string }>) {
  const stream = useRunStream(runId);
  const { run } = stream;
  const back = (
    <Link href="/runs" className="text-sm underline underline-offset-4">
      All runs
    </Link>
  );

  if (!run) {
    let note = "Loading…";
    if (stream.error === "not_found") note = "There is no such run.";
    else if (stream.error) note = "Couldn't load the run.";
    return (
      <PageShell title="Run" description={note}>
        {back}
      </PageShell>
    );
  }

  const facts = [
    ["Commit", run.commitSha?.slice(0, 7) ?? "—"],
    ["Cost", formatUsd(run.costUsd)],
    ["Requested", formatDateTime(run.createdAt)],
    ["Finished", run.finishedAt ? formatDateTime(run.finishedAt) : "—"],
  ];
  let connection = "";
  if (!isFinished(run)) connection = stream.connected ? "Live" : "Reconnecting…";
  if (stream.error) connection = "Updates stopped. Reload the page.";

  return (
    <PageShell
      title={`${run.repository.owner}/${run.repository.name}`}
      description={`${words(run.type)} run`}
    >
      {back}
      <Card>
        <CardContent className="flex flex-wrap items-center gap-x-8 gap-y-2 text-sm">
          <StatusBadge status={run.status} />
          {run.failureReason && <span>{words(run.failureReason)}</span>}
          <dl className="flex flex-wrap gap-x-8 gap-y-2">
            {facts.map(([label, value]) => (
              <div key={label} className="flex gap-2">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <span role="status" className="ml-auto text-xs text-muted-foreground">
            {connection}
          </span>
        </CardContent>
      </Card>
      <Section title="Pipeline">
        <Pipeline run={run} stage={stream.stage ?? run.stage} />
      </Section>
      {run.type === "security_review" && (
        <Section title="Findings">
          {run.status === "succeeded" && <RunFindings runId={runId} />}
          {run.status === "failed" && (
            <p className="text-sm text-muted-foreground">The run failed, so it has no findings.</p>
          )}
          {!isFinished(run) && (
            <p className="text-sm text-muted-foreground">
              {stream.provisional} reported so far. They appear here if the run succeeds.
            </p>
          )}
        </Section>
      )}
      {(run.type === "plan_fix" || run.type === "implement_fix") && (
        <Section title="Fix">
          <RunFix runId={runId} running={!isFinished(run)} />
        </Section>
      )}
      <Section title="Log">
        <RunLog run={run} stream={stream} />
      </Section>
    </PageShell>
  );
}
