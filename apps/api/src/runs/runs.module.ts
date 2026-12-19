import { Module } from "@nestjs/common";
import { AccessModule } from "../access/access.module";
import { GitHubModule } from "../github/github.module";
import { DAILY_BUDGETS } from "../jobs/budgets";
import { DEFAULT_DAILY_BUDGETS } from "../jobs/job-policy";
import { JobsModule } from "../jobs/jobs.module";
import {
  DEFAULT_RUN_STREAM_OPTIONS,
  RUN_STREAM_OPTIONS,
  RunStreamService,
} from "./run-stream.service";
import { RunsController } from "./runs.controller";
import { RunsService } from "./runs.service";

@Module({
  imports: [AccessModule, GitHubModule, JobsModule],
  controllers: [RunsController],
  providers: [
    RunsService,
    RunStreamService,
    { provide: RUN_STREAM_OPTIONS, useValue: DEFAULT_RUN_STREAM_OPTIONS },
    { provide: DAILY_BUDGETS, useValue: DEFAULT_DAILY_BUDGETS },
  ],
})
export class RunsModule {}
