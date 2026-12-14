import { Controller, Get, Query } from "@nestjs/common";
import { type UserListQuery, UserListQuerySchema, type UserPage } from "@agent-console/shared";
import { Roles } from "../access/access.decorators";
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
}
