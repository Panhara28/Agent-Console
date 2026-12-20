import {
  type AgentFinding,
  type ExplanationResult,
  type FixPlanResult,
  type JobEvent,
  MAX_FINDINGS_PER_JOB,
  MAX_JOB_EVENTS,
  MAX_LOG_TEXT_LENGTH,
  type RunStage,
} from "@agent-console/shared";
import type { Log } from "../log.js";
import { cutText } from "../text.js";
import { type ApiClient, ApiUnavailableError } from "./api-client.js";

/** The API takes 100 KB (102,400 bytes) per request. This leaves room for what is around the events. */
export const MAX_EVENTS_BYTES = 100_000;
const MAX_EVENTS_PER_REQUEST = 100;
/** Room for every finding, the stage and the worker's own lines, however much the agent logs. */
export const MAX_LOG_EVENTS = MAX_JOB_EVENTS - MAX_FINDINGS_PER_JOB - 150;
/** Logs wait here while the API is away. Past this, new ones are dropped. */
const MAX_WAITING_EVENTS = 1_000;

export interface ReporterTimes {
  /** Collects events for this long before it sends them. */
  flushMs: number;
  /** Renews the lease when there is nothing to send. Far below the API's 2 minutes. */
  heartbeatMs: number;
  retryMs: number;
  maxRetryMs: number;
  /** The lease is gone after this long without an answer, as it is for the API. */
  silenceMs: number;
}
export const REPORTER_TIMES: ReporterTimes = {
  flushMs: 1_000,
  heartbeatMs: 30_000,
  retryMs: 1_000,
  maxRetryMs: 10_000,
  silenceMs: 2 * 60_000,
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewEvent = DistributiveOmit<JobEvent, "seq">;
type Finished = Extract<JobEvent, { type: "job_finished" }>["payload"];

export interface JobReporterOptions {
  api: Pick<ApiClient, "sendEvents">;
  jobId: string;
  leaseId: string;
  log: Log;
  /** Called once, when this worker no longer holds the job. Nothing more can be reported. */
  onLost: () => void;
  times?: Partial<ReporterTimes>;
}

/** Sends a job's events in order, each once, and keeps its lease alive in between. */
export class JobReporter {
  private readonly times: ReporterTimes;
  private readonly waiting: { event: JobEvent; bytes: number }[] = [];
  private readonly loop: Promise<boolean>;
  private lastSeq = 0;
  private logs = 0;
  private droppedLogs = false;
  private finished = false;
  private wake: { on: "event" | "finish"; now: () => void } | undefined;

  constructor(private readonly options: JobReporterOptions) {
    this.times = { ...REPORTER_TIMES, ...options.times };
    this.loop = this.send();
  }

  stage(stage: RunStage): void {
    this.add({ type: "stage_changed", payload: { stage } });
  }

  /** The worker's own few lines always get through. The agent's are dropped past the limits. */
  log(source: "worker" | "agent" | "tool", text: string): void {
    if (source !== "worker") {
      if (this.droppedLogs) return;
      if (this.logs >= MAX_LOG_EVENTS || this.waiting.length >= MAX_WAITING_EVENTS) {
        this.droppedLogs = true;
        this.log("worker", "There are too many log lines. The rest are not shown.");
        return;
      }
      this.logs += 1;
    }
    this.add({ type: "log", payload: { source, text: cutText(text, MAX_LOG_TEXT_LENGTH) } });
  }

  finding(finding: AgentFinding): void {
    this.add({ type: "finding", payload: finding });
  }

  /** The last event. True once the API has it; false if the job was lost. */
  finish(payload: Finished): Promise<boolean> {
    this.add({ type: "job_finished", payload });
    this.finished = true;
    this.wakeUp("finish");
    return this.loop;
  }

  private add(event: NewEvent): void {
    if (this.finished) return;
    this.lastSeq += 1;
    const numbered = { ...event, seq: this.lastSeq } as JobEvent;
    this.waiting.push({ event: numbered, bytes: eventBytes(numbered) });
    this.wakeUp("event");
  }

  private async send(): Promise<boolean> {
    const { api, jobId, leaseId, log, onLost } = this.options;
    const { flushMs, heartbeatMs, retryMs, maxRetryMs, silenceMs } = this.times;
    let lastAnswer = Date.now();
    let retryAfter = retryMs;
    for (;;) {
      if (this.waiting.length === 0) {
        if (this.finished) return true;
        await this.sleep(heartbeatMs, "event");
      }
      if (this.waiting.length > 0 && !this.finished) await this.sleep(flushMs, "finish");
      const batch = this.nextBatch();
      try {
        await api.sendEvents(jobId, { leaseId, events: batch });
        this.waiting.splice(0, batch.length);
        lastAnswer = Date.now();
        retryAfter = retryMs;
      } catch (err) {
        if (err instanceof ApiUnavailableError && Date.now() - lastAnswer < silenceMs) {
          // Sending the same events again is safe: the API skips those it has.
          await this.sleep(retryAfter);
          retryAfter = Math.min(retryAfter * 2, maxRetryMs);
          continue;
        }
        log("warn", "this worker no longer holds the job", {
          jobId,
          reason: err instanceof Error ? err.message : "unknown",
        });
        onLost();
        return false;
      }
    }
  }

  private nextBatch(): JobEvent[] {
    const batch: JobEvent[] = [];
    let bytes = 0;
    for (const { event, bytes: size } of this.waiting.slice(0, MAX_EVENTS_PER_REQUEST)) {
      bytes += size;
      if (batch.length > 0 && bytes > MAX_EVENTS_BYTES) break;
      batch.push(event);
    }
    return batch;
  }

  /** With `on`, an event or a finish ends it early. A finish ends both. */
  private async sleep(ms: number, on?: "event" | "finish"): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (on === undefined) return;
      this.wake = {
        on,
        now: () => {
          clearTimeout(timer);
          resolve();
        },
      };
    });
    this.wake = undefined;
  }

  private wakeUp(by: "event" | "finish"): void {
    if (by === "finish" || this.wake?.on === "event") this.wake?.now();
  }
}

/** With the comma that follows it. */
function eventBytes(event: JobEvent): number {
  return Buffer.byteLength(JSON.stringify(event)) + 1;
}

/** False only for an explanation full of control characters: the API's size limit would refuse it. */
export function explanationFitsInRequest(explanation: ExplanationResult): boolean {
  const usage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costFinal: true };
  return (
    eventBytes({
      seq: MAX_JOB_EVENTS,
      type: "job_finished",
      payload: { outcome: "succeeded", usage, explanation },
    }) <= MAX_EVENTS_BYTES
  );
}

/** False only for a finding full of control characters: the API's size limit would refuse it. */
export function fitsInRequest(finding: AgentFinding): boolean {
  return eventBytes({ seq: MAX_JOB_EVENTS, type: "finding", payload: finding }) <= MAX_EVENTS_BYTES;
}

/** False only for a plan full of control characters: the API's size limit would refuse it. */
export function planFitsInRequest(plan: FixPlanResult): boolean {
  const usage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costFinal: true };
  return (
    eventBytes({
      seq: MAX_JOB_EVENTS,
      type: "job_finished",
      payload: { outcome: "succeeded", usage, plan },
    }) <= MAX_EVENTS_BYTES
  );
}
