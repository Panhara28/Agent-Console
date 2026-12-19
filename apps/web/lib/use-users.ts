"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { UserPageSchema } from "@agent-console/shared";
import { api } from "@/lib/api";
import { search } from "@/lib/search";

/** For admins only: the API refuses everyone else. */
export function useUsers() {
  return useInfiniteQuery({
    queryKey: ["users"],
    queryFn: ({ pageParam }) => api.get(`/users${search({ cursor: pageParam })}`, UserPageSchema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
}
