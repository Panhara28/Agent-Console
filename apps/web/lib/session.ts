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

type SessionChange = "signed-in" | "signed-out";

/** Tells the other tabs, which otherwise keep showing whoever was signed in before. */
export function announceSession(change: SessionChange): void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(change);
  channel.close();
}

/**
 * Signs out here and in every other tab. Pages are loaded afresh rather than navigated to, so
 * nothing fetched for this user stays in memory.
 */
export async function signOut(): Promise<void> {
  await api.post("/auth/logout");
  announceSession("signed-out");
  loadPage("/login");
}

export function useSessionChangesFromOtherTabs(): void {
  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = ({ data }: MessageEvent<SessionChange>) =>
      loadPage(data === "signed-out" ? "/login" : "/");
    return () => channel.close();
  }, []);
}
