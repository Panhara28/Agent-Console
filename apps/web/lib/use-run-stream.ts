"use client";

import { useQueryClient } from "@tanstack/react-query";
import type { Run, RunStage, RunStreamMessage } from "@agent-console/shared";
import { useEffect, useReducer } from "react";
import { api, ApiError } from "@/lib/api";
import { followRun } from "@/lib/run-stream";

/** Older lines are dropped from the page, so that a long run can't make it unusable. */
export const MAX_LOG_LINES = 2000;
const MAX_LOG_CHARS = 1_000_000;

/** How many of the oldest lines to leave out to stay within both limits. */
function overflow(logs: Entry<"log">[]): number {
  let chars = 0;
  let kept = 0;
  while (kept < Math.min(logs.length, MAX_LOG_LINES)) {
    chars += logs[logs.length - 1 - kept]?.payload.text.length ?? 0;
    if (chars > MAX_LOG_CHARS) break;
    kept += 1;
  }
  return logs.length - kept;
}

type Entry<T extends RunStreamMessage["type"]> = Extract<RunStreamMessage, { type: T }>;

export interface RunStreamState {
  run?: Run;
  stage?: RunStage;
  logs: Entry<"log">[];
  dropped: number;
  provisional: number;
  connected: boolean;
  error?: "not_found" | "failed";
}

type Action =
  | { type: "messages"; messages: RunStreamMessage[] }
  | { type: "connected"; connected: boolean }
  | { type: "error"; error: "not_found" | "failed" };

const EMPTY: RunStreamState = { logs: [], dropped: 0, provisional: 0, connected: false };

function reduce(state: RunStreamState, action: Action): RunStreamState {
  if (action.type === "connected") return { ...state, connected: action.connected };
  if (action.type === "error") return { ...state, connected: false, error: action.error };
  let { run, stage, provisional } = state;
  const added: Entry<"log">[] = [];
  for (const message of action.messages) {
    if (message.type === "run") run = message.run;
    else if (message.type === "stage_changed") stage = message.payload.stage;
    else if (message.type === "finding") provisional += 1;
    else added.push(message);
  }
  const logs = added.length > 0 ? [...state.logs, ...added] : state.logs;
  const over = added.length > 0 ? overflow(logs) : 0;
  return {
    ...state,
    run,
    stage,
    provisional,
    logs: over > 0 ? logs.slice(over) : logs,
    dropped: state.dropped + over,
  };
}

/** The run as it happens. Mount with `key={runId}`, so another run starts empty. */
export function useRunStream(runId: string): RunStreamState {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const queryClient = useQueryClient();

  useEffect(() => {
    const stop = new AbortController();
    void followRun({
      signal: stop.signal,
      open: (lastEventId, signal) =>
        api.stream(
          `/runs/${runId}/events`,
          lastEventId ? { "Last-Event-ID": lastEventId } : {},
          signal,
        ),
      onMessages: (messages) => dispatch({ type: "messages", messages }),
      onConnection: (connected) => dispatch({ type: "connected", connected }),
    }).catch((error: unknown) => {
      const status = error instanceof ApiError ? error.status : undefined;
      // Signed out, or a password change is due: the AuthGate acts on it.
      if (status === 401 || status === 403) {
        void queryClient.invalidateQueries({ queryKey: ["me"] });
      }
      dispatch({ type: "error", error: status === 404 ? "not_found" : "failed" });
    });
    return () => stop.abort();
  }, [runId, queryClient]);

  return state;
}
