import { Inject, Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import { JOB_QUEUE_NAME, type JobQueuePayload } from "@agent-console/shared";
import { Queue } from "bullmq";
import type Redis from "ioredis";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { createRedisClient } from "../redis/redis.module";

/** How long adding a job may take. A job that isn't added in time is left to the sweeper. */
export const ENQUEUE_TIMEOUT_MS = 2_000;

/** The queue's name in Redis. Tests replace it, so test files never share a queue. */
export const JOB_QUEUE_OPTIONS = Symbol("JOB_QUEUE_OPTIONS");
export interface JobQueueOptions {
  name: string;
}
export const DEFAULT_JOB_QUEUE_OPTIONS: JobQueueOptions = { name: JOB_QUEUE_NAME };

interface Connection {
  queue: Queue<JobQueuePayload>;
  client: Redis;
}

/**
 * Adds job ids to BullMQ. The Job table stays the source of truth: losing Redis loses nothing,
 * and adding an id twice is harmless, because only one start can succeed.
 */
@Injectable()
export class JobQueueService implements OnApplicationShutdown {
  private readonly logger = new Logger("JobQueue");
  private connection: Connection | undefined;
  private closed = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(JOB_QUEUE_OPTIONS) private readonly options: JobQueueOptions,
  ) {}

  /** Rejects when Redis doesn't take the job within ENQUEUE_TIMEOUT_MS. */
  async add(jobId: string): Promise<void> {
    if (this.closed) throw new Error("The job queue is closed");
    const connection = (this.connection ??= this.connect());
    let timer: NodeJS.Timeout | undefined;
    try {
      const added = connection.queue.add(
        "run",
        { jobId },
        // The job id stops a second copy while one is waiting. Finished entries are removed, so the
        // sweeper can add a job again that a worker took but never started.
        { jobId, attempts: 1, removeOnComplete: true, removeOnFail: true },
      );
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Redis timed out")), ENQUEUE_TIMEOUT_MS);
      });
      await Promise.race([added, timeout]);
    } catch (err) {
      // BullMQ never recovers from a failed first connection, so start over next time.
      if (this.connection === connection) this.connection = undefined;
      this.drop(connection);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    this.closed = true;
    const connection = this.connection;
    this.connection = undefined;
    if (!connection) return;
    await connection.queue.close().catch(() => undefined);
    this.drop(connection);
  }

  private connect(): Connection {
    // Its own connection: BullMQ adds scripts and listeners to the client it is given.
    const client = createRedisClient(this.config.REDIS_URL);
    const queue = new Queue<JobQueuePayload>(this.options.name, { connection: client });
    // Without a listener a connection error would be an uncaught exception.
    queue.on("error", () => this.logger.warn("The job queue's Redis connection failed"));
    return { queue, client };
  }

  private drop({ queue, client }: Connection): void {
    void queue.close().catch(() => undefined);
    client.disconnect();
  }
}
