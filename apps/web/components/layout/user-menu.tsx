"use client";

import { ChevronsUpDown, KeyRound, LogOut } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { signOut } from "@/lib/session";

export function UserMenu() {
  const { email, role } = useUser();
  const [failed, setFailed] = useState(false);

  return (
    <>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          Couldn&apos;t sign out. Try again.
        </p>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label="Open user menu"
              className="flex w-full min-w-0 items-center gap-2.5 rounded-lg text-left focus-visible:outline-2"
            />
          }
        >
          <Avatar className="size-8">
            <AvatarFallback className="bg-primary/25 text-xs font-medium uppercase">
              {email.slice(0, 2)}
            </AvatarFallback>
          </Avatar>
          <span className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
            <span className="block truncate text-sm font-medium">{email}</span>
            <span className="block truncate text-xs text-muted-foreground capitalize">{role}</span>
          </span>
          <ChevronsUpDown className="size-4 text-muted-foreground group-data-[collapsible=icon]:hidden" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-56">
          <DropdownMenuItem render={<Link href="/change-password" />}>
            <KeyRound />
            Change password
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => {
              setFailed(false);
              signOut().catch(() => setFailed(true));
            }}
          >
            <LogOut />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
