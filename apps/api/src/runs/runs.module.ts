import { Module } from "@nestjs/common";
import { GitHubModule } from "../github/github.module";
import { JobsModule } from "../jobs/jobs.module";
import { RunsController } from "./runs.controller";
import { RunsService } from "./runs.service";

@Module({
  imports: [GitHubModule, JobsModule],
  controllers: [RunsController],
  providers: [RunsService],
})
export class RunsModule {}
