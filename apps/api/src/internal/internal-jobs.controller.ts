import { Body, Controller, HttpCode, HttpStatus, Param, Post, Req, Res } from "@nestjs/common";
import {
  type ChangeSetRequest,
  ChangeSetRequestSchema,
  type ChangeSetResponse,
  EmptyBodySchema,
  type JobEventsRequest,
  JobEventsRequestSchema,
  type JobEventsResponse,
  JobIdParamSchema,
  type JobLeaseRequest,
  JobLeaseRequestSchema,
  type SourceTokenResponse,
  type StartJobResponse,
} from "@agent-console/shared";
import { Audited, SkipCsrf, WorkerOnly } from "../access/access.decorators";
import { clientInfo, type HttpRequest, type HttpResponse } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { JobsService } from "../jobs/jobs.service";

/** What the worker calls. Not for browsers: the reverse proxy must block /internal/. */
@Controller("internal/jobs")
export class InternalJobsController {
  constructor(private readonly jobs: JobsService) {}

  @WorkerOnly()
  @SkipCsrf()
  @Audited("job.started")
  @Post(":id/start")
  @HttpCode(HttpStatus.OK)
  start(
    @Param("id", new ZodValidationPipe(JobIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
  ): Promise<StartJobResponse> {
    return this.jobs.start(id, clientInfo(req));
  }

  @WorkerOnly()
  @SkipCsrf()
  @Audited("job.source_token_issued")
  @Post(":id/source-token")
  @HttpCode(HttpStatus.OK)
  sourceToken(
    @Param("id", new ZodValidationPipe(JobIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(JobLeaseRequestSchema)) body: JobLeaseRequest,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<SourceTokenResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.jobs.issueSourceToken(id, body.leaseId, clientInfo(req));
  }

  /** Audited when a job ends; log batches are kept as job events instead. */
  @WorkerOnly()
  @SkipCsrf()
  @Audited("job.finished")
  @Post(":id/events")
  @HttpCode(HttpStatus.OK)
  events(
    @Param("id", new ZodValidationPipe(JobIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(JobEventsRequestSchema)) body: JobEventsRequest,
    @Req() req: HttpRequest,
  ): Promise<JobEventsResponse> {
    return this.jobs.recordEvents(id, body, clientInfo(req));
  }

  /** What an implement_fix job built. Up to CHANGE_SET_BODY_LIMIT; see configureApp. */
  @WorkerOnly()
  @SkipCsrf()
  @Audited("fix.change_received")
  @Post(":id/change-set")
  @HttpCode(HttpStatus.OK)
  changeSet(
    @Param("id", new ZodValidationPipe(JobIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(ChangeSetRequestSchema)) body: ChangeSetRequest,
    @Req() req: HttpRequest,
  ): Promise<ChangeSetResponse> {
    return this.jobs.recordChangeSet(id, body, clientInfo(req));
  }
}
