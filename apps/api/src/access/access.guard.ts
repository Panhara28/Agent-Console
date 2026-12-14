import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { HttpRequest } from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import { ACCESS_RULE, type AccessRule } from "./access.decorators";
import { SessionResolver } from "./session-resolver.service";

/**
 * Global deny-by-default guard. A route must declare @Public(), @Authenticated() or @Roles(...);
 * anything else is refused with 403. Roles are read from the database on every request, so a
 * role change or a disabled account takes effect immediately.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionResolver,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_RULE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!rule) throw new ForbiddenException("No access rule");
    if (rule.kind === "public") return true;

    const request = context.switchToHttp().getRequest<HttpRequest>();
    const token = request.cookies?.[ACCESS_COOKIE];
    const auth = token ? await this.sessions.resolve(token) : null;
    if (!auth) throw new UnauthorizedException();

    if (rule.kind === "roles" && !rule.roles.includes(auth.role)) {
      throw new ForbiddenException();
    }
    request.auth = auth;
    return true;
  }
}
