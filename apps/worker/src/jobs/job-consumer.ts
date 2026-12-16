import { JOB_QUEUE_NAME, JobQueuePayloadSchema } from "@agent-console/shared";
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import type { Log } from "../log.js";

export interface JobConsumerOptions {
  redisUrl: string;
  /** Runs one job. The Job table decides what happens to it, so the queue ignores the outcome. */
  handle: (jobId: string) => Promise<void>;
  log: Log;
  queueName?: string;
}

const WARN_EVERY_MS = 60_000;

/** Takes job ids from BullMQ, one at a time. */
export class JobConsumer {
  private readonly client: Redis;
  private readonly worker: Worker;

  constructor({ redisUrl, handle, log, queueName = JOB_QUEUE_NAME }: JobConsumerOptions) {
    // BullMQ requires null here: it waits for Redis to come back instead of failing.
    this.client = new Redis(redisUrl, { maxRetriesPerRequest: null });
    let lastWarning = 0;
    const connectionFailed = () => {
      // BullMQ and Redis report every attempt to reconnect.
      if (Date.now() - lastWarning < WARN_EVERY_MS) return;
      lastWarning = Date.now();
      log("warn", "the job queue's Redis connection failed");
    };
    this.client.on("error", connectionFailed);
    this.worker = new Worker(
      queueName,
      async ({ data }) => {
        const payload = JobQueuePayloadSchema.safeParse(data);
        if (!payload.success) {
          log("error", "ignored a queue entry that isn't a job");
          return;
        }
        try {
          await handle(payload.data.jobId);
        } catch (err) {
          // Not rethrown: BullMQ would store the message in Redis.
          log("error", "a job ended with an unexpected error", {
            jobId: payload.data.jobId,
            error: err instanceof Error ? err.name : "unknown",
          });
        }
      },
      {
        connection: this.client,
        concurrency: 1,
        // Never hand a job to a second worker. The API's lease decides that a worker is gone.
        maxStalledCount: 0,
      },
    );
    this.worker.on("error", connectionFailed);
  }

  /** Takes no more jobs, and waits for the current one. */
  async close(): Promise<void> {
    await this.worker.close();
    this.client.disconnect();
  }
}
