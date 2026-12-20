import { FixPlanExpiry } from "./fix-plan-expiry";
import { FixPublisher } from "./fix-publisher";
import { Module } from "@nestjs/common";
import { GitHubModule } from "../github/github.module";
import { InternalJobsController } from "../internal/internal-jobs.controller";
import { JobDispatcher } from "./job-dispatcher.service";
import { DEFAULT_JOB_QUEUE_OPTIONS, JOB_QUEUE_OPTIONS, JobQueueService } from "./job-queue.service";
import { DEFAULT_SWEEP_INTERVAL_MS, JobSweeper, SWEEP_INTERVAL_MS } from "./job-sweeper.service";
import { JobsService } from "./jobs.service";
import { RunChanges } from "./run-changes.service";

@Module({
  imports: [GitHubModule],
  controllers: [InternalJobsController],
  providers: [
    JobsService,
    RunChanges,
    JobQueueService,
    JobDispatcher,
    JobSweeper,
    FixPlanExpiry,
    FixPublisher,
    { provide: JOB_QUEUE_OPTIONS, useValue: DEFAULT_JOB_QUEUE_OPTIONS },
    { provide: SWEEP_INTERVAL_MS, useValue: DEFAULT_SWEEP_INTERVAL_MS },
  ],
  exports: [JobDispatcher, JobsService, RunChanges],
})
export class JobsModule {}
