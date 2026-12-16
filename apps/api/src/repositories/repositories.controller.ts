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
  type ConnectRepositoryRequest,
  ConnectRepositoryRequestSchema,
  EmptyBodySchema,
  type PullRequestListQuery,
  PullRequestListQuerySchema,
  type PullRequestPage,
  RepositoryIdParamSchema,
  type RepositoryListQuery,
  RepositoryListQuerySchema,
  type RepositoryPage,
  type RepositorySummary,
} from "@agent-console/shared";
import { Audited, Authenticated, Roles } from "../access/access.decorators";
import { clientInfo, type HttpRequest, requireAuth } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { RepositoriesService } from "./repositories.service";

/** Admins connect and disable repositories; every signed-in user can see them. */
@Controller("repositories")
export class RepositoriesController {
  constructor(private readonly repositories: RepositoriesService) {}

  @Authenticated()
  @Get()
  list(
    @Query(new ZodValidationPipe(RepositoryListQuerySchema)) query: RepositoryListQuery,
  ): Promise<RepositoryPage> {
    return this.repositories.list(query);
  }

  /** 200, not 201: connecting a repository again is how it is refreshed or re-enabled. */
  @Roles("admin")
  @Audited("repository.connected")
  @Post()
  @HttpCode(HttpStatus.OK)
  connect(
    @Body(new ZodValidationPipe(ConnectRepositoryRequestSchema)) body: ConnectRepositoryRequest,
    @Req() req: HttpRequest,
  ): Promise<RepositorySummary> {
    return this.repositories.connect(body, requireAuth(req).userId, clientInfo(req));
  }

  @Roles("admin")
  @Audited("repository.disabled")
  @Post(":id/disable")
  @HttpCode(HttpStatus.OK)
  disable(
    @Param("id", new ZodValidationPipe(RepositoryIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
  ): Promise<RepositorySummary> {
    return this.repositories.disable(id, requireAuth(req).userId, clientInfo(req));
  }

  @Authenticated()
  @Get(":id/pull-requests")
  pullRequests(
    @Param("id", new ZodValidationPipe(RepositoryIdParamSchema)) id: string,
    @Query(new ZodValidationPipe(PullRequestListQuerySchema)) query: PullRequestListQuery,
  ): Promise<PullRequestPage> {
    return this.repositories.pullRequests(id, query);
  }
}
