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
} from "@nestjs/common";
import {
  type AllFindingsQuery,
  AllFindingsQuerySchema,
  type Finding,
  type FindingExplanationResponse,
  type FindingFixResponse,
  FindingIdParamSchema,
  type FindingPage,
  type IgnoreFindingRequest,
  IgnoreFindingRequestSchema,
} from "@agent-console/shared";
import { APPROVER_ROLES, Audited, Authenticated, Roles } from "../access/access.decorators";
import { clientInfo, type HttpRequest, requireAuth } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { FindingsService } from "./findings.service";

const findingId = new ZodValidationPipe(FindingIdParamSchema);

/** Every signed-in user can see findings; only approvers and admins can ignore one. */
@Controller("findings")
export class FindingsController {
  constructor(private readonly findings: FindingsService) {}

  @Authenticated()
  @Get()
  list(
    @Query(new ZodValidationPipe(AllFindingsQuerySchema)) query: AllFindingsQuery,
  ): Promise<FindingPage> {
    return this.findings.list(query);
  }

  @Authenticated()
  @Get(":id")
  get(@Param("id", findingId) id: string): Promise<Finding> {
    return this.findings.get(id);
  }

  @Authenticated()
  @Get(":id/explanation")
  explanation(@Param("id", findingId) id: string): Promise<FindingExplanationResponse> {
    return this.findings.explanation(id);
  }

  @Authenticated()
  @Get(":id/fix")
  fix(@Param("id", findingId) id: string): Promise<FindingFixResponse> {
    return this.findings.fix(id);
  }

  @Roles(...APPROVER_ROLES)
  @Audited("finding.ignored")
  @Post(":id/ignore")
  @HttpCode(HttpStatus.OK)
  ignore(
    @Param("id", findingId) id: string,
    @Body(new ZodValidationPipe(IgnoreFindingRequestSchema)) body: IgnoreFindingRequest,
    @Req() req: HttpRequest,
  ): Promise<Finding> {
    return this.findings.ignore(id, body.reason, requireAuth(req).userId, clientInfo(req));
  }
}
