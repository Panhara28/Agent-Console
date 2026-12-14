import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import {
  type ChangeRoleRequest,
  ChangeRoleRequestSchema,
  type CreateUserRequest,
  CreateUserRequestSchema,
  type UserListQuery,
  EmptyBodySchema,
  UserIdParamSchema,
  UserListQuerySchema,
  type UserPage,
  type UserSummary,
} from "@agent-console/shared";
import { Audited, Roles } from "../access/access.decorators";
import { clientInfo, type HttpRequest } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { UsersService } from "./users.service";

/** Admin-only user management. Every handler names its role rule. */
@Controller("users")
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Roles("admin")
  @Get()
  list(@Query(new ZodValidationPipe(UserListQuerySchema)) query: UserListQuery): Promise<UserPage> {
    return this.users.list(query);
  }

  @Roles("admin")
  @Audited("user.created")
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body(new ZodValidationPipe(CreateUserRequestSchema)) body: CreateUserRequest,
    @Req() req: HttpRequest,
  ): Promise<UserSummary> {
    return this.users.create(body, requireAuth(req).userId, clientInfo(req));
  }

  @Roles("admin")
  @Audited("user.role_changed")
  @Patch(":id/role")
  changeRole(
    @Param("id", new ZodValidationPipe(UserIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(ChangeRoleRequestSchema)) body: ChangeRoleRequest,
    @Req() req: HttpRequest,
  ): Promise<UserSummary> {
    return this.users.changeRole(id, body.role, requireAuth(req).userId, clientInfo(req));
  }

  @Roles("admin")
  @Audited("user.disabled")
  @Post(":id/disable")
  @HttpCode(HttpStatus.OK)
  disable(
    @Param("id", new ZodValidationPipe(UserIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
  ): Promise<UserSummary> {
    return this.users.disable(id, requireAuth(req).userId, clientInfo(req));
  }

  @Roles("admin")
  @Audited("user.enabled")
  @Post(":id/enable")
  @HttpCode(HttpStatus.OK)
  enable(
    @Param("id", new ZodValidationPipe(UserIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
  ): Promise<UserSummary> {
    return this.users.enable(id, requireAuth(req).userId, clientInfo(req));
  }
}

/** AccessGuard has set req.auth on every role-restricted route. */
function requireAuth(req: HttpRequest) {
  if (!req.auth) throw new UnauthorizedException();
  return req.auth;
}
