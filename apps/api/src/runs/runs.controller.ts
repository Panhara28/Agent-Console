import type { ServerResponse } from "node:http";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import {
  type ApprovePlanRequest,
  ApprovePlanRequestSchema,
  EmptyBodySchema,
  FindingIdParamSchema,
  type FindingListQuery,
  FindingListQuerySchema,
  type FindingPage,
  LastEventIdSchema,
  RepositoryIdParamSchema,
  type Run,
  type RunFixResponse,
  RunIdParamSchema,
  type RunListQuery,
  RunListQuerySchema,
  type RunPage,
  type RejectPlanRequest,
  RejectPlanRequestSchema,
} from "@agent-console/shared";
import {
  APPROVER_ROLES,
  Audited,
  Authenticated,
  OPERATOR_ROLES,
  Roles,
} from "../access/access.decorators";
import {
  clientInfo,
  headerValue,
  type HttpRequest,
  type HttpResponse,
  requireAuth,
} from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { RequiredIdempotencyKey } from "../idempotency/idempotency-key.decorator";
import { RunStreamService } from "./run-stream.service";
import { RunsService } from "./runs.service";

const lastEventId = new ZodValidationPipe(LastEventIdSchema);

/** Operators start runs; every signed-in user can see them, as they can the repositories. */
@Controller()
export class RunsController {
  constructor(
    private readonly runs: RunsService,
    private readonly streams: RunStreamService,
  ) {}

  /** 202: the review is queued. Send the same Idempotency-Key when retrying. */
  @Roles(...OPERATOR_ROLES)
  @Audited("run.requested")
  @Post("repositories/:id/security-reviews")
  async startSecurityReview(
    @Param("id", new ZodValidationPipe(RepositoryIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @RequiredIdempotencyKey() key: string,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<Run> {
    const { userId } = requireAuth(req);
    const { status, body } = await this.runs.startSecurityReview(id, userId, key, clientInfo(req));
    res.status(status);
    return body;
  }

  /** 202: the explanation is queued. Send the same Idempotency-Key when retrying. */
  @Roles(...OPERATOR_ROLES)
  @Audited("run.requested")
  @Post("findings/:id/explain")
  async explain(
    @Param("id", new ZodValidationPipe(FindingIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @RequiredIdempotencyKey() key: string,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<Run> {
    const { userId } = requireAuth(req);
    const { status, body } = await this.runs.startExplanation(id, userId, key, clientInfo(req));
    res.status(status);
    return body;
  }

  /** 202: the plan is queued. Send the same Idempotency-Key when retrying. */
  @Roles(...OPERATOR_ROLES)
  @Audited("run.requested")
  @Post("findings/:id/fix")
  async fix(
    @Param("id", new ZodValidationPipe(FindingIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @RequiredIdempotencyKey() key: string,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<Run> {
    const { userId } = requireAuth(req);
    const { status, body } = await this.runs.startFix(id, userId, key, clientInfo(req));
    res.status(status);
    return body;
  }

  /** The plan is approved and its fix is queued. 403 `self_approval_forbidden`, 409 `plan_not_awaiting`. */
  @Roles(...APPROVER_ROLES)
  @Audited("fix_plan.approved")
  @Post("runs/:id/fix/approve")
  @HttpCode(HttpStatus.OK)
  approveFix(
    @Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(ApprovePlanRequestSchema)) body: ApprovePlanRequest,
    @Req() req: HttpRequest,
  ): Promise<RunFixResponse> {
    return this.runs.approveFix(id, body, requireAuth(req).userId, clientInfo(req));
  }

  @Roles(...APPROVER_ROLES)
  @Audited("fix_plan.rejected")
  @Post("runs/:id/fix/reject")
  @HttpCode(HttpStatus.OK)
  rejectFix(
    @Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(RejectPlanRequestSchema)) body: RejectPlanRequest,
    @Req() req: HttpRequest,
  ): Promise<RunFixResponse> {
    return this.runs.rejectFix(id, body, requireAuth(req).userId, clientInfo(req));
  }

  @Authenticated()
  @Get("runs/:id/fix")
  fixOf(@Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string): Promise<RunFixResponse> {
    return this.runs.fix(id);
  }

  @Authenticated()
  @Get("runs")
  list(@Query(new ZodValidationPipe(RunListQuerySchema)) query: RunListQuery): Promise<RunPage> {
    return this.runs.list(query);
  }

  @Authenticated()
  @Get("runs/:id")
  get(@Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string): Promise<Run> {
    return this.runs.get(id);
  }

  /** Server-sent events (RunStreamMessageSchema). Resumes after `Last-Event-ID`. */
  @Authenticated()
  @Get("runs/:id/events")
  async events(
    @Param("id", new ZodValidationPipe(RunIdParamSchema)) runId: string,
    @Req() req: HttpRequest,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const after = lastEventId.transform(headerValue(req, "last-event-id"));
    const { userId } = requireAuth(req);
    const accessToken = req.cookies?.[ACCESS_COOKIE];
    if (!accessToken) throw new UnauthorizedException();
    const headersOnly = req.method === "HEAD";
    await this.streams.stream(
      { runId, userId, accessToken, after: BigInt(after || 0), headersOnly },
      res,
    );
  }

  @Authenticated()
  @Get("runs/:id/findings")
  findings(
    @Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string,
    @Query(new ZodValidationPipe(FindingListQuerySchema)) query: FindingListQuery,
  ): Promise<FindingPage> {
    return this.runs.findings(id, query);
  }
}
