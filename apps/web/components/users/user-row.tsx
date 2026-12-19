"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Role, RoleSchema, type UserSummary } from "@agent-console/shared";
import { useState } from "react";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { TableCell, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";

export function UserRow({ user, isSelf }: Readonly<{ user: UserSummary; isSelf: boolean }>) {
  const queryClient = useQueryClient();
  const [chosen, setChosen] = useState<Role>();
  const [confirming, setConfirming] = useState(false);
  const change = useMutation({
    mutationFn: (send: () => Promise<Response>) => send(),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: ["users"] });
      setChosen(undefined);
      setConfirming(false);
    },
  });
  const path = `/users/${encodeURIComponent(user.id)}`;
  const disabled = user.disabledAt !== null;

  return (
    <TableRow>
      <TableCell className="font-medium">
        {user.email}
        {isSelf && <span className="ml-2 text-xs text-muted-foreground">you</span>}
        {change.isError && (
          <span role="alert" className="block text-xs text-destructive">
            Couldn&apos;t change this user.
          </span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <select
            aria-label={`Role of ${user.email}`}
            className="h-7 rounded-lg border bg-popover px-2 text-sm disabled:opacity-50"
            value={chosen ?? user.role}
            disabled={isSelf || change.isPending}
            onChange={(event) => setChosen(RoleSchema.parse(event.target.value))}
          >
            {RoleSchema.options.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
          {chosen && chosen !== user.role && (
            <Button
              size="sm"
              disabled={change.isPending}
              onClick={() => change.mutate(() => api.patch(`${path}/role`, { role: chosen }))}
            >
              Save role
            </Button>
          )}
        </div>
      </TableCell>
      <TableCell>
        <StatusBadge status={disabled ? "disabled" : "active"} />
      </TableCell>
      <TableCell>{formatDateTime(user.createdAt)}</TableCell>
      <TableCell>
        <div className="flex justify-end">
          {disabled ? (
            <Button
              size="sm"
              variant="outline"
              disabled={change.isPending}
              onClick={() => change.mutate(() => api.post(`${path}/enable`))}
            >
              Enable
            </Button>
          ) : (
            <Button
              size="sm"
              variant={confirming ? "destructive" : "ghost"}
              disabled={isSelf || change.isPending}
              onClick={() =>
                confirming ? change.mutate(() => api.post(`${path}/disable`)) : setConfirming(true)
              }
            >
              {confirming ? "Confirm disable" : "Disable"}
            </Button>
          )}
        </div>
      </TableCell>
    </TableRow>
  );
}
