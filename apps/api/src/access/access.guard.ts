import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PASSWORD_CHANGE_REQUIRED, type PasswordChangeRequiredError } from "@agent-console/shared";
import type { HttpRequest } from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import { ACCESS_RULE, ALLOW_PENDING_PASSWORD_CHANGE, type AccessRule } from "./access.decorators";
import { SessionResolver } from "./session-resolver.service";

/** Never echoes anything about the request or the user. */
const PASSWORD_CHANGE_REQUIRED_BODY: PasswordChangeRequiredError = {
  statusCode: 403,
  error: "Forbidden",
  message: "Password change required",
  code: PASSWORD_CHANGE_REQUIRED,
};

/**
 * Global deny-by-default guard. A route must declare @Public(), @Authenticated() or @Roles(...);
 * anything else is refused with 403. Roles are read from the database on every request, so a
 * role change or a disabled account takes effect immediately.
 *
 * A session whose user still has to replace the admin-chosen password (mustChangePassword) is
 * refused with 403 password_change_required on every route that doesn't carry
 * @AllowPendingPasswordChange() on its handler (deny by default, before the role check; 403 and
 * not 401, so clients don't start a refresh loop). Denied requests aren't audited.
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

    if (
      auth.mustChangePassword &&
      // Handler only: a class-level marker would silently allow every route added later.
      !this.reflector.get<boolean | undefined>(ALLOW_PENDING_PASSWORD_CHANGE, context.getHandler())
    ) {
      throw new ForbiddenException(PASSWORD_CHANGE_REQUIRED_BODY);
    }
    if (rule.kind === "roles" && !rule.roles.includes(auth.role)) {
      throw new ForbiddenException();
    }
    request.auth = auth;
    return true;
  }
}
