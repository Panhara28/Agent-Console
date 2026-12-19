"use client";

import { Button } from "@/components/ui/button";

/** What a paged list shows under its rows: loading, an error, nothing yet, or more to load. */
export function ListState({
  query,
  count,
  empty,
}: Readonly<{
  query: {
    isPending: boolean;
    isError: boolean;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    refetch: () => unknown;
    fetchNextPage: () => unknown;
  };
  count: number;
  empty: string;
}>) {
  const note = "py-6 text-center text-sm text-muted-foreground";
  if (query.isPending) return <p className={note}>Loading…</p>;
  if (query.isError) {
    return (
      <div role="alert" className={note}>
        Couldn&apos;t load the list.{" "}
        <Button variant="link" onClick={() => void query.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  if (count === 0) return <p className={note}>{empty}</p>;
  if (!query.hasNextPage) return null;
  return (
    <Button
      variant="outline"
      className="self-center"
      disabled={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}
    >
      Load more
    </Button>
  );
}
