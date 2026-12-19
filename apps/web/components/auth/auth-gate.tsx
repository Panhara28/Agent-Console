"use client";

import { loadPage } from "@/lib/load-page";
import type { MeResponse } from "@agent-console/shared";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { useMe, useSessionChangesFromOtherTabs } from "@/lib/session";

const UserContext = createContext<MeResponse | null>(null);

export function useUser(): MeResponse {
  const user = useContext(UserContext);
  if (!user) throw new Error("useUser needs an AuthGate above it");
  return user;
}

/** Shows its pages to signed-in users only. The API enforces access; this only routes. */
export function AuthGate({ children }: Readonly<{ children: ReactNode }>) {
  const { data, error, refetch } = useMe();
  useSessionChangesFromOtherTabs();

  const signedOut = error instanceof ApiError && error.status === 401;
  const mustChange = data?.mustChangePassword === true;
  useEffect(() => {
    if (signedOut) loadPage("/login", true);
    else if (mustChange) loadPage("/change-password", true);
  }, [signedOut, mustChange]);

  if (data && !signedOut && !mustChange) {
    return <UserContext.Provider value={data}>{children}</UserContext.Provider>;
  }
  return (
    <div className="grid min-h-svh w-full place-items-center p-4 text-sm text-muted-foreground">
      {error && !signedOut ? (
        <div role="alert" className="flex flex-col items-center gap-3">
          Couldn&apos;t reach the server.
          <Button variant="outline" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <p>Loading…</p>
      )}
    </div>
  );
}
