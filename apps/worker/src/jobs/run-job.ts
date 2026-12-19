import {
  type AgentFinding,
  type ExplanationResult,
  type JobUsage,
  MAX_RAW_RESULT_BYTES,
  type StartJobResponse,
  type WorkerFailureReason,
  type NotReviewed,
  type SourceCheck,
} from "@agent-console/shared";
import {
  type AgentEvent,
  type AgentResult,
  type AgentRunner,
  NO_USAGE,
} from "../agent/agent-runner.js";
import { parseExplanationResult, parseReviewResult } from "../agent/review-result.js";
import type { Log } from "../log.js";
import { type GitHubSource, type Source, SourceError } from "../source/github-source.js";
import { cutToJsonBytes } from "../text.js";
import { type ApiClient, ApiConflictError, ApiUnavailableError } from "./api-client.js";
import {
  explanationFitsInRequest,
  fitsInRequest,
  JobReporter,
  type ReporterTimes,
} from "./job-reporter.js";

/** How long a stopped runner may take to destroy its sandbox before the job is reported anyway. */
export const STOP_GRACE_MS = 5_000;
const MAX_PATH_LENGTH_SHOWN = 200;
/** Of files that don't match. Any one of them fails the job. */
const MAX_MISMATCHES_SHOWN = 10;
/** Content that wasn't reviewed must be named, so this list gets many lines. */
const PATHS_PER_LINE = 25;
const MAX_NOT_REVIEWED_LINES = 50;

export interface JobDependencies {
  api: ApiClient;
  source: Pick<GitHubSource, "download">;
  runner: AgentRunner;
  log: Log;
  /** Aborts when the worker shuts down. */
  shutdown: AbortSignal;
  stopGraceMs?: number;
  reporterTimes?: Partial<ReporterTimes>;
}

type StopReason = "time_limit" | "turn_limit" | "lost" | "shutdown";
type Outcome =
  | { ok: true; findings: AgentFinding[]; explanation?: ExplanationResult; usage: JobUsage }
  | { ok: false; reason: WorkerFailureReason; detail: string; usage: JobUsage; rawResult?: string };

/** The job was told to stop, so its result no longer matters. */
class Stopped extends Error {}

/** Runs one job from its start to its final report. Never rejects on a failed job. */
export async function runJob(jobId: string, deps: JobDependencies): Promise<void> {
  const { api, log, shutdown } = deps;
  if (shutdown.aborted) return;
  // Before the API starts the job: if the sandbox is busy, the job stays queued, and the API's
  // sweeper adds it to the queue again.
  if (deps.runner.ready && !(await deps.runner.ready())) {
    log("info", "the sandbox is busy: the job stays queued", { jobId });
    return;
  }
  // The time limit counts from before the start, so it always ends before the API's own deadline.
  const requestedAt = Date.now();
  let job: StartJobResponse;
  try {
    job = await api.start(jobId);
  } catch (err) {
    // Already started or ended elsewhere, or the API is away. If the job is still queued, the
    // API's sweeper adds it to the queue again.
    const expected = err instanceof ApiConflictError || err instanceof ApiUnavailableError;
    log(expected ? "info" : "error", "the job didn't start", { jobId, reason: messageOf(err) });
    return;
  }
  log("info", "job started", { jobId, runId: job.runId, type: job.type });
  await new JobRun(job, requestedAt, deps).finish();
}

class JobRun {
  private readonly stopper = new AbortController();
  private readonly reporter: JobReporter;
  private stopReason: StopReason | undefined;
  private usage: JobUsage = NO_USAGE;
  private sourceChecked = false;

  constructor(
    private readonly job: StartJobResponse,
    private readonly requestedAt: number,
    private readonly deps: JobDependencies,
  ) {
    this.reporter = new JobReporter({
      api: deps.api,
      jobId: job.jobId,
      leaseId: job.leaseId,
      log: deps.log,
      onLost: () => this.stop("lost"),
      times: deps.reporterTimes,
    });
  }

  async finish(): Promise<void> {
    const { jobId, limits } = this.job;
    const { log, shutdown } = this.deps;
    const onShutdown = () => this.stop("shutdown");
    shutdown.addEventListener("abort", onShutdown);
    if (shutdown.aborted) onShutdown();
    const timeLeft = this.requestedAt + limits.timeLimitSeconds * 1000 - Date.now();
    const timer = setTimeout(() => this.stop("time_limit"), timeLeft);
    let outcome: Outcome | null;
    try {
      this.reporter.stage("security_review");
      outcome = await this.run();
      if (this.stopReason === "lost") outcome = null;
    } catch (err) {
      outcome = this.stopReason === "lost" ? null : this.failure(err);
    } finally {
      clearTimeout(timer);
      shutdown.removeEventListener("abort", onShutdown);
    }
    // The API has already ended the job, or will.
    if (outcome === null) return;

    if (outcome.ok) {
      for (const finding of outcome.findings) this.reporter.finding(finding);
    } else {
      this.reporter.log("worker", outcome.detail);
    }
    const reported = await this.reporter.finish(
      outcome.ok
        ? {
            outcome: "succeeded",
            usage: outcome.usage,
            ...(outcome.explanation === undefined ? {} : { explanation: outcome.explanation }),
          }
        : {
            outcome: "failed",
            reason: outcome.reason,
            usage: outcome.usage,
            ...(outcome.rawResult === undefined ? {} : { rawResult: outcome.rawResult }),
          },
    );
    if (!reported) return;
    log("info", "job finished", {
      jobId,
      outcome: outcome.ok ? "succeeded" : outcome.reason,
      turns: outcome.usage.turns,
      costUsd: outcome.usage.costUsd,
    });
  }

  /** Running one kind of job as another would answer the wrong question and cost money. */
  private run(): Promise<Outcome> {
    const { type, finding } = this.job;
    if (type === "security_review" && finding === undefined) return this.review();
    if (type === "explain_finding" && finding !== undefined) return this.review(finding);
    return Promise.resolve({
      ok: false,
      reason: "agent_error",
      detail: "This worker can't run this job.",
      usage: { ...NO_USAGE, costFinal: true },
    });
  }

  /** A security review, or with a finding the explanation of that finding. */
  private async review(explain?: AgentFinding): Promise<Outcome> {
    const source = await this.getSource();
    this.reporter.log(
      "worker",
      `Downloaded commit ${source.commitSha}: ${source.entries.length} files, ${source.tarball.length} bytes compressed.`,
    );
    const result = await this.runAgent(source, explain);
    if (result.outcome === "source_rejected") {
      throw new SourceError(describeRejection(result.check));
    }
    const { usage } = result;
    switch (result.outcome) {
      case "turn_limit":
      case "cost_limit":
        return { ok: false, reason: result.outcome, detail: LIMIT_DETAILS[result.outcome], usage };
      case "failed":
        return { ok: false, reason: "agent_error", detail: result.detail, usage };
      case "completed": {
        // Nobody may take a review for complete when the source was never checked.
        if (!this.sourceChecked) throw new Error("the source wasn't checked");
        const limit = this.limitPassed(usage);
        if (limit) return { ok: false, reason: limit, detail: LIMIT_DETAILS[limit], usage };
        if (explain !== undefined) {
          const explanation = parseExplanationResult(result.text);
          if (explanation && explanationFitsInRequest(explanation)) {
            return { ok: true, findings: [], explanation, usage };
          }
        } else {
          const findings = parseReviewResult(result.text);
          if (findings?.every(fitsInRequest)) return { ok: true, findings, usage };
        }
        return {
          ok: false,
          reason: "invalid_output",
          detail: explain
            ? "The agent's answer doesn't have one valid JSON block with a verdict and a text."
            : "The agent's answer doesn't have one valid JSON block with findings.",
          usage,
          rawResult: cutToJsonBytes(result.text, MAX_RAW_RESULT_BYTES),
        };
      }
    }
  }

  private async getSource(): Promise<Source> {
    const { jobId, leaseId } = this.job;
    // Not stopped early: a token that the API has issued must arrive here to be revoked.
    const grant = await this.deps.api.sourceToken(jobId, leaseId).catch((err: unknown) => {
      if (err instanceof ApiConflictError && err.code === "job_lease_lost") this.stop("lost");
      this.deps.log("warn", "no source token", { jobId, reason: messageOf(err) });
      throw new SourceError("The API didn't give access to the repository.");
    });
    // Gives the token back, even when the job has already stopped.
    return this.deps.source.download(grant, this.stopper.signal);
  }

  private async runAgent(source: Source, finding?: AgentFinding): Promise<AgentResult> {
    const { jobId, type, limits } = this.job;
    const { signal } = this.stopper;
    if (signal.aborted) throw new Stopped();
    // run() lets only these two get here.
    if (type !== "security_review" && type !== "explain_finding") throw new Error("Not a review");
    const run = this.deps.runner.run({
      jobId,
      type,
      ...(finding === undefined ? {} : { finding }),
      limits,
      source,
      signal,
    });
    let ended = false;
    try {
      for (;;) {
        const step = await unlessStopped(run.next(), signal);
        if (step.done) {
          ended = true;
          return step.value;
        }
        this.onEvent(step.value);
      }
    } catch (err) {
      if (!(err instanceof Stopped)) ended = true;
      throw err;
    } finally {
      if (!ended) await this.waitForSandbox(run);
    }
  }

  private onEvent(event: AgentEvent): void {
    switch (event.type) {
      case "log":
        this.reporter.log(event.source, event.text);
        break;
      case "source_checked":
        this.sourceChecked = true;
        this.reporter.log("worker", `All ${event.check.files} files match GitHub's list.`);
        for (const line of describeNotReviewed(event.check.notReviewed)) {
          this.reporter.log("worker", line);
        }
        break;
      case "usage":
        this.usage = event.usage;
        // The CLI doesn't count its subagents' turns, so it wouldn't stop here by itself.
        if (this.limitPassed(event.usage) === "turn_limit") this.stop("turn_limit");
        break;
    }
  }

  private limitPassed(usage: JobUsage): "turn_limit" | "cost_limit" | null {
    const { maxTurns, maxCostUsd } = this.job.limits;
    if (usage.turns > maxTurns) return "turn_limit";
    return usage.costUsd > maxCostUsd ? "cost_limit" : null;
  }

  /** The runner destroys the sandbox when its signal aborts. Don't wait for it for ever. */
  private async waitForSandbox(run: ReturnType<AgentRunner["run"]>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const tooLong = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.deps.stopGraceMs ?? STOP_GRACE_MS);
    });
    const closed = run.return(undefined as never).catch(() => undefined);
    if ((await Promise.race([closed, tooLong])) === "timeout") {
      this.deps.log("error", "the sandbox didn't stop in time", { jobId: this.job.jobId });
    }
    clearTimeout(timer);
  }

  private failure(err: unknown): Outcome {
    const { usage } = this;
    switch (this.stopReason) {
      case "time_limit":
      case "turn_limit": {
        const detail = LIMIT_DETAILS[this.stopReason];
        return { ok: false, reason: this.stopReason, detail, usage };
      }
      case "shutdown":
        return { ok: false, reason: "sandbox_error", detail: "The worker was stopped.", usage };
    }
    if (err instanceof SourceError) {
      return { ok: false, reason: "source_error", detail: err.message, usage };
    }
    // The message could hold anything, so only the error's name goes to the log.
    const name = err instanceof Error ? err.name : "unknown";
    this.deps.log("error", "the sandbox failed", { jobId: this.job.jobId, error: name });
    return { ok: false, reason: "sandbox_error", detail: "The sandbox failed.", usage };
  }

  /** The first reason counts. */
  private stop(reason: StopReason): void {
    if (this.stopReason !== undefined) return;
    this.stopReason = reason;
    this.stopper.abort();
  }
}

/**
 * Waits for a promise, or rejects with Stopped as soon as the signal aborts. Not Promise.race with
 * one promise for the whole job: that would keep every step's result in memory until the end.
 */
function unlessStopped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Stopped());
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.finally(() => signal.removeEventListener("abort", onAbort)).then(resolve, reject);
  });
}

const LIMIT_DETAILS = {
  time_limit: "The review reached its time limit.",
  turn_limit: "The review reached its turn limit.",
  cost_limit: "The review reached its cost limit.",
};

function describeRejection(check: Extract<SourceCheck, { ok: false }>): string {
  const parts = [
    ["Missing from the download", check.missing],
    ["Changed in the download", check.changed],
    ["Not in the commit", check.unexpected],
  ] as const;
  return [
    "The source doesn't match GitHub's file list, so it wasn't reviewed.",
    ...parts.filter(([, paths]) => paths.length > 0).map(([title, paths]) => list(title, paths)),
  ].join(" ");
}

function describeNotReviewed(items: readonly NotReviewed[]): string[] {
  const titles = {
    submodule: "Not reviewed (submodules)",
    lfs_pointer: "Not reviewed (stored in Git LFS)",
  };
  return Object.entries(titles).flatMap(([reason, title]) => {
    const paths = items.filter((item) => item.reason === reason).map(({ path }) => path);
    const lines: string[] = [];
    for (let from = 0; from < paths.length; from += PATHS_PER_LINE) {
      if (lines.length === MAX_NOT_REVIEWED_LINES) {
        lines.push(`${title}: ${paths.length - from} more that are not listed here.`);
        break;
      }
      lines.push(`${title}: ${quoted(paths.slice(from, from + PATHS_PER_LINE))}.`);
    }
    return lines;
  });
}

function list(title: string, paths: readonly string[]): string {
  const more = paths.length - MAX_MISMATCHES_SHOWN;
  const shown = quoted(paths.slice(0, MAX_MISMATCHES_SHOWN));
  return `${title}: ${shown}${more > 0 ? ` and ${more} more` : ""}.`;
}

/** JSON keeps a path's own line breaks and quotes from looking like our text. */
const quoted = (paths: readonly string[]) =>
  paths.map((path) => JSON.stringify(path.slice(0, MAX_PATH_LENGTH_SHOWN))).join(", ");

/** Our own errors have safe messages. Others might not. */
function messageOf(err: unknown): string {
  return err instanceof Error && err.name.startsWith("Api") ? err.message : "unexpected error";
}
