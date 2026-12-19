"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { type AuditLogEntry, AuditLogPageSchema } from "@agent-console/shared";
import { useEffect } from "react";
import { ListState } from "@/components/list-state";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { UntrustedText } from "@/components/untrusted-text";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { search } from "@/lib/search";
import { useUsers } from "@/lib/use-users";

const MAX_USER_PAGES = 20;

export function AuditLog() {
  const query = useInfiniteQuery({
    queryKey: ["audit-logs"],
    queryFn: ({ pageParam }) =>
      api.get(`/audit-logs${search({ cursor: pageParam })}`, AuditLogPageSchema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const entries = query.data?.pages.flatMap((page) => page.items) ?? [];
  // Every page of users, so that each actor shows by email. A team's accounts are few; the cap
  // only keeps a faulty cursor from making requests without end.
  const accounts = useUsers();
  const { hasNextPage, isFetching, isError, fetchNextPage } = accounts;
  const loaded = accounts.data?.pages.length ?? 0;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError && loaded < MAX_USER_PAGES) void fetchNextPage();
  }, [hasNextPage, isFetching, isError, loaded, fetchNextPage]);
  const users = accounts.data?.pages.flatMap((page) => page.items) ?? [];
  const emails = new Map(users.map((user) => [user.id, user.email]));
  const actor = (entry: AuditLogEntry) =>
    (entry.actorId && (emails.get(entry.actorId) ?? entry.actorId)) || entry.actorType;

  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        {entries.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Who</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>Details</TableHead>
                <TableHead>Address</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => (
                <TableRow key={entry.id}>
                  <TableCell>{formatDateTime(entry.createdAt)}</TableCell>
                  <TableCell>{actor(entry)}</TableCell>
                  <TableCell className="font-mono text-xs">{entry.action}</TableCell>
                  <TableCell className="font-mono text-xs">
                    {entry.targetType ? `${entry.targetType} ${entry.targetId ?? ""}` : "—"}
                  </TableCell>
                  <TableCell className="max-w-md min-w-80 overflow-hidden font-mono text-xs whitespace-normal">
                    {/* Can hold what a person or GitHub wrote. */}
                    {entry.metadata ? <UntrustedText text={JSON.stringify(entry.metadata)} /> : "—"}
                  </TableCell>
                  <TableCell className="font-mono text-xs">{entry.ip ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ListState query={query} count={entries.length} empty="Nothing logged yet." />
      </CardContent>
    </Card>
  );
}
