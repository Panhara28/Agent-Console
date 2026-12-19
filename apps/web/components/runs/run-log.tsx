"use client";

import { LOG_RETENTION_DAYS, type Run } from "@agent-console/shared";
import { useEffect, useRef } from "react";
import { UntrustedText } from "@/components/untrusted-text";
import { isFinished } from "@/lib/run-stream";
import type { RunStreamState } from "@/lib/use-run-stream";

function emptyText(run: Run) {
  if (!isFinished(run)) return "Nothing logged yet.";
  return `No log. Logs are deleted after ${LOG_RETENTION_DAYS} days.`;
}

export function RunLog({ run, stream }: Readonly<{ run: Run; stream: RunStreamState }>) {
  const box = useRef<HTMLDivElement>(null);
  // Follows new lines, unless the reader has scrolled up.
  const atEnd = useRef(true);
  useEffect(() => {
    if (atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [stream.logs]);

  if (stream.logs.length === 0) {
    return <p className="text-sm text-muted-foreground">{emptyText(run)}</p>;
  }
  return (
    <div
      ref={box}
      role="log"
      aria-label="Run log"
      tabIndex={0}
      className="max-h-96 overflow-auto rounded-lg border bg-background/60 p-3 font-mono text-xs"
      onScroll={(event) => {
        const { scrollTop, clientHeight, scrollHeight } = event.currentTarget;
        atEnd.current = scrollHeight - scrollTop - clientHeight < 24;
      }}
    >
      {stream.dropped > 0 && (
        <p className="text-muted-foreground">{stream.dropped} earlier lines are not shown.</p>
      )}
      {stream.logs.map((line) => (
        <div key={line.id} className="flex gap-3">
          <span className="w-12 shrink-0 text-muted-foreground">{line.payload.source}</span>
          <UntrustedText text={line.payload.text} />
        </div>
      ))}
    </div>
  );
}
