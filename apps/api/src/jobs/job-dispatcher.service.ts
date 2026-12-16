import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { JobQueueService } from "./job-queue.service";

/** Hands a committed job to the queue. Call it only after the job's transaction has committed. */
@Injectable()
export class JobDispatcher {
  private readonly logger = new Logger("JobQueue");

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: JobQueueService,
  ) {}

  /** Never rejects. False when it didn't work: the sweeper tries again. */
  async dispatch(jobId: string): Promise<boolean> {
    try {
      await this.queue.add(jobId);
      await this.prisma.job.updateMany({
        where: { id: jobId, status: "queued" },
        data: { enqueuedAt: new Date() },
      });
      return true;
    } catch {
      this.logger.warn(`Job ${jobId} wasn't added to the queue; the sweeper will try again`);
      return false;
    }
  }
}
