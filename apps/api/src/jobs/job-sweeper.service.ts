import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { PrismaService } from "../prisma/prisma.service";
import { JobDispatcher } from "./job-dispatcher.service";
import { REQUEUE_AFTER_MS, START_DEADLINE_MS } from "./job-policy";
import { JobsService } from "./jobs.service";

/** Null turns the timer off; tests call sweep() themselves. */
export const SWEEP_INTERVAL_MS = Symbol("SWEEP_INTERVAL_MS");
export const DEFAULT_SWEEP_INTERVAL_MS = 30_000;

const JOBS_PER_SWEEP = 50;
export const PRUNE_BATCH = 500;
const PRUNE_BATCHES_PER_SWEEP = 10;

/**
 * Repairs what a crash or a Redis outage leaves behind, and deletes expired idempotency keys.
 * Safe to run in several API processes at once: every step checks again under a lock, or is
 * harmless when done twice.
 */
@Injectable()
export class JobSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("JobSweeper");
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly dispatcher: JobDispatcher,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SWEEP_INTERVAL_MS) private readonly intervalMs: number | null,
  ) {}

  onApplicationBootstrap(): void {
    if (this.intervalMs === null) return;
    this.timer = setInterval(() => {
      // A slow sweep is never overlapped by the next one.
      this.running ??= this.sweep().finally(() => (this.running = undefined));
    }, this.intervalMs);
    this.timer.unref();
  }

  /** Before the job queue closes. */
  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** Never rejects: a step that fails is logged, and tried again in the next sweep. */
  async sweep(now = new Date()): Promise<void> {
    await this.step("failing expired leases", () => this.failExpiredLeases(now));
    await this.step("failing jobs that never started", () => this.failUnstarted(now));
    if (this.config.WORKER_API_TOKEN !== undefined) {
      await this.step("adding jobs to the queue", () => this.requeue(now));
    }
    await this.step("pruning idempotency keys", () => this.pruneIdempotencyKeys(now));
  }

  private async step(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      // The class name only: database errors can quote values.
      this.logger.error(`${name} failed (${err instanceof Error ? err.name : "unknown"})`);
    }
  }

  private async failExpiredLeases(now: Date): Promise<void> {
    const due = await this.prisma.job.findMany({
      where: { status: "running", leaseExpiresAt: { lte: now } },
      orderBy: { leaseExpiresAt: "asc" },
      take: JOBS_PER_SWEEP,
      select: { id: true },
    });
    for (const { id } of due) {
      await this.step(`failing job ${id}`, async () => {
        const failed = await this.jobs.failIfDue(
          id,
          "lease_expired",
          (job) =>
            job.status === "running" && job.leaseExpiresAt !== null && job.leaseExpiresAt <= now,
          now,
        );
        if (failed) this.logger.warn(`Job ${id} failed: its worker stopped reporting`);
      });
    }
  }

  private async failUnstarted(now: Date): Promise<void> {
    const deadline = new Date(now.getTime() - START_DEADLINE_MS);
    const due = await this.prisma.job.findMany({
      where: { status: "queued", createdAt: { lte: deadline } },
      take: JOBS_PER_SWEEP,
      select: { id: true },
    });
    for (const { id } of due) {
      await this.step(`failing job ${id}`, async () => {
        const failed = await this.jobs.failIfDue(
          id,
          "not_started",
          (job) => job.status === "queued" && job.createdAt <= deadline,
          now,
        );
        if (failed) this.logger.warn(`Job ${id} failed: no worker started it in time`);
      });
    }
  }

  private async requeue(now: Date): Promise<void> {
    const before = new Date(now.getTime() - REQUEUE_AFTER_MS);
    const missed = await this.prisma.job.findMany({
      where: {
        status: "queued",
        OR: [{ enqueuedAt: null }, { enqueuedAt: { lte: before } }],
      },
      // Nulls sort first: jobs that were never added go before those added long ago.
      orderBy: { enqueuedAt: "asc" },
      take: JOBS_PER_SWEEP,
      select: { id: true },
    });
    for (const { id } of missed) {
      // Redis is down: the rest would only time out as well.
      if (!(await this.dispatcher.dispatch(id))) return;
    }
  }

  /** In small batches by id, so a replayed request never waits long for one of these locks. */
  private async pruneIdempotencyKeys(now: Date): Promise<void> {
    for (let batch = 0; batch < PRUNE_BATCHES_PER_SWEEP; batch++) {
      const expired = await this.prisma.idempotencyKey.findMany({
        where: { expiresAt: { lte: now } },
        orderBy: { expiresAt: "asc" },
        take: PRUNE_BATCH,
        select: { id: true },
      });
      if (expired.length === 0) return;
      await this.prisma.idempotencyKey.deleteMany({
        where: { id: { in: expired.map((row) => row.id) }, expiresAt: { lte: now } },
      });
      if (expired.length < PRUNE_BATCH) return;
    }
  }
}
