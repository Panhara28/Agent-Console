"use client";

import { RUN_STATUSES, type RunStatus } from "@agent-console/shared";
import Link from "next/link";
import { useState } from "react";
import { ListState } from "@/components/list-state";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, formatUsd, words } from "@/lib/format";
import { useRepositories, useRuns } from "@/lib/queries";

const SELECT = "h-8 rounded-lg border bg-popover px-2 text-sm capitalize";

export function RunList() {
  const [repositoryId, setRepositoryId] = useState<string>();
  const [status, setStatus] = useState<RunStatus>();
  const query = useRuns({ repositoryId, status });
  const runs = query.data?.pages.flatMap((page) => page.items) ?? [];
  // The first page of repositories is enough to filter by until there are more than 50.
  const repositories = useRepositories().data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex items-center gap-2">
            <Label htmlFor="repository">Repository</Label>
            <select
              id="repository"
              className={SELECT}
              value={repositoryId ?? ""}
              onChange={(event) => setRepositoryId(event.target.value || undefined)}
            >
              <option value="">All</option>
              {repositories.map((repository) => (
                <option key={repository.id} value={repository.id}>
                  {repository.owner}/{repository.name}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <Label htmlFor="status">Status</Label>
            <select
              id="status"
              className={SELECT}
              value={status ?? ""}
              onChange={(event) =>
                setStatus(RUN_STATUSES.find((value) => value === event.target.value))
              }
            >
              <option value="">All</option>
              {RUN_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </div>
        </div>
        {runs.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Repository</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead>Cost</TableHead>
                <TableHead>Requested</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell className="font-medium">
                    <Link className="underline-offset-4 hover:underline" href={`/runs/${run.id}`}>
                      {run.repository.owner}/{run.repository.name}
                    </Link>
                  </TableCell>
                  <TableCell className="capitalize">{words(run.type)}</TableCell>
                  <TableCell>
                    <StatusBadge status={run.status} />
                    {run.failureReason && (
                      <span className="ml-2 text-xs text-muted-foreground">
                        {words(run.failureReason)}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {run.commitSha?.slice(0, 7) ?? "—"}
                  </TableCell>
                  <TableCell>{formatUsd(run.costUsd)}</TableCell>
                  <TableCell>{formatDateTime(run.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ListState query={query} count={runs.length} empty="No runs match." />
      </CardContent>
    </Card>
  );
}
