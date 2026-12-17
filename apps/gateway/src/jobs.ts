import { createHash, randomBytes } from "node:crypto";
import type { JobUsage, RegisterGatewayJobRequest } from "@agent-console/shared";
import {
  MAX_ACTIVE_JOBS,
  MAX_JOB_COST_USD,
  MAX_JOB_PARALLEL_REQUESTS,
  MAX_JOB_REQUESTS,
  MAX_JOB_SECONDS,
  MAX_JOB_TOKENS,
} from "./policy.js";
import { microsToUsd, type TokenUsage } from "./pricing.js";

/** How long the usage of an ended job can still be read. */
const KEEP_ENDED_MS = 60 * 60_000;

export type Refusal = "ended" | "request_limit" | "token_limit" | "cost_limit" | "parallel_limit";

/** Money set aside for one request. Settle it once. */
export interface Reservation {
  /** Without a cost, the request may have cost anything up to the reservation: all of it counts. */
  settle(actual?: { micros: number; tokens: TokenUsage }): void;
}

/** What one job has used. */
export class GatewayJob {
  private readonly controller = new AbortController();
  private final: JobUsage | undefined;
  private spent = 0;
  private reserved = 0;
  private requests = 0;
  private turns = 0;
  private parallel = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private readonly logged = new Set<Refusal>();

  constructor(private readonly maxMicros: number) {}

  /** Aborts when the job ends. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Call leave() after the request if this returns null. */
  enter(): Refusal | null {
    if (this.final) return "ended";
    if (this.requests >= MAX_JOB_REQUESTS) return "request_limit";
    if (this.inputTokens + this.outputTokens >= MAX_JOB_TOKENS) return "token_limit";
    if (this.parallel >= MAX_JOB_PARALLEL_REQUESTS) return "parallel_limit";
    this.requests++;
    this.parallel++;
    return null;
  }

  /** True once for each reason, so a sandbox can't fill the log. */
  isNewRefusal(reason: Refusal): boolean {
    if (this.logged.has(reason)) return false;
    this.logged.add(reason);
    return true;
  }

  leave(): void {
    this.parallel--;
  }

  /** Null when it doesn't fit in what is left. Parallel requests can't take the same money. */
  reserve(micros: number): Reservation | null {
    if (this.final || this.spent + this.reserved + micros > this.maxMicros) return null;
    this.reserved += micros;
    this.turns++;
    let settled = false;
    return {
      settle: (actual) => {
        if (settled) return;
        settled = true;
        this.reserved -= micros;
        this.spent += actual?.micros ?? micros;
        if (!actual) return;
        const { input, cacheWrite, cacheRead, output } = actual.tokens;
        this.inputTokens += input + cacheWrite + cacheRead;
        this.outputTokens += output;
      },
    };
  }

  /** So far, with running requests at the most they can cost. */
  usage(): JobUsage {
    return (
      this.final ?? {
        turns: this.turns,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        costUsd: microsToUsd(this.spent + this.reserved),
      }
    );
  }

  /** Cuts off running requests. The usage doesn't change any more. */
  end(): JobUsage {
    this.final ??= this.usage();
    this.controller.abort();
    return this.final;
  }

  get ended(): boolean {
    return this.final !== undefined;
  }
}

const digest = (credential: string): string =>
  createHash("sha256").update(credential).digest("base64");

/** In memory only: after a restart, no old credential works. */
export class JobRegistry {
  private readonly byId = new Map<
    string,
    { job: GatewayJob; key: string; timer: NodeJS.Timeout }
  >();
  private readonly byCredential = new Map<string, GatewayJob>();

  /** Null when the job is known already, also if it has ended, or when there are too many. */
  register({ jobId, maxCostUsd, timeLimitSeconds }: RegisterGatewayJobRequest): string | null {
    if (this.byId.has(jobId) || this.byCredential.size >= MAX_ACTIVE_JOBS) return null;
    const credential = `acj_${randomBytes(32).toString("base64url")}`;
    const key = digest(credential);
    const job = new GatewayJob(Math.floor(Math.min(maxCostUsd, MAX_JOB_COST_USD) * 1_000_000));
    const timer = setTimeout(
      () => this.end(jobId),
      Math.min(timeLimitSeconds, MAX_JOB_SECONDS) * 1000,
    ).unref();
    this.byId.set(jobId, { job, key, timer });
    this.byCredential.set(key, job);
    return credential;
  }

  find(credential: string | undefined): GatewayJob | undefined {
    return credential === undefined ? undefined : this.byCredential.get(digest(credential));
  }

  usage(jobId: string): JobUsage | null {
    return this.byId.get(jobId)?.job.usage() ?? null;
  }

  /** Can be repeated: the answer stays the same. */
  end(jobId: string): JobUsage | null {
    const entry = this.byId.get(jobId);
    if (!entry) return null;
    if (!entry.job.ended) {
      clearTimeout(entry.timer);
      this.byCredential.delete(entry.key);
      entry.timer = setTimeout(() => this.byId.delete(jobId), KEEP_ENDED_MS).unref();
    }
    return entry.job.end();
  }

  endAll(): void {
    for (const id of this.byId.keys()) this.end(id);
  }
}
