import { Body, Controller, Get, Param, Post, Query, Req, Res } from "@nestjs/common";
import {
  EmptyBodySchema,
  type FindingListQuery,
  FindingListQuerySchema,
  type FindingPage,
  RepositoryIdParamSchema,
  type Run,
  RunIdParamSchema,
  type RunListQuery,
  RunListQuerySchema,
  type RunPage,
} from "@agent-console/shared";
import { Audited, Authenticated, OPERATOR_ROLES, Roles } from "../access/access.decorators";
import { clientInfo, type HttpRequest, type HttpResponse, requireAuth } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { RequiredIdempotencyKey } from "../idempotency/idempotency-key.decorator";
import { RunsService } from "./runs.service";

/** Operators start runs; every signed-in user can see them, as they can the repositories. */
@Controller()
export class RunsController {
  constructor(private readonly runs: RunsService) {}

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

  @Authenticated()
  @Get("runs/:id/findings")
  findings(
    @Param("id", new ZodValidationPipe(RunIdParamSchema)) id: string,
    @Query(new ZodValidationPipe(FindingListQuerySchema)) query: FindingListQuery,
  ): Promise<FindingPage> {
    return this.runs.findings(id, query);
  }
}
