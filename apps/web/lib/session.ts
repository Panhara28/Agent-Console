"use client";

import { loadPage } from "@/lib/load-page";
import { useQuery } from "@tanstack/react-query";
import { MeResponseSchema } from "@agent-console/shared";
import { useEffect } from "react";
import { api, ApiError } from "@/lib/api";

const CHANNEL = "ac-session";

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: () => api.get("/auth/me", MeResponseSchema),
    retry: (count, error) => !(error instanceof ApiError) && count < 2,
  });
}

/**
 * Signs out here and in every other tab. Pages are loaded afresh rather than navigated to, so
 * nothing fetched for this user stays in memory.
 */
export async function signOut(): Promise<void> {
  await api.post("/auth/logout");
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage("signed-out");
  channel.close();
  loadPage("/login");
}

export function useSignOutFromOtherTabs(): void {
  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = () => loadPage("/login");
    return () => channel.close();
  }, []);
}
