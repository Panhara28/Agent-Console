import { createHash, timingSafeEqual } from "node:crypto";
import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PASSWORD_CHANGE_REQUIRED, type PasswordChangeRequiredError } from "@agent-console/shared";
import { headerValue, type HttpRequest } from "../common/http";
import { ACCESS_COOKIE } from "../common/tokens";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { ACCESS_RULE, ALLOW_PENDING_PASSWORD_CHANGE, type AccessRule } from "./access.decorators";
import { SessionResolver } from "./session-resolver.service";

/** Never echoes anything about the request or the user. */
const PASSWORD_CHANGE_REQUIRED_BODY: PasswordChangeRequiredError = {
  statusCode: 403,
  error: "Forbidden",
  message: "Password change required",
  code: PASSWORD_CHANGE_REQUIRED,
};

/** 503 while agent jobs are off, 401 for anything but the worker's bearer token. */
function assertWorker(request: HttpRequest, expected: string | undefined): void {
  if (expected === undefined) throw new ServiceUnavailableException("Agent jobs are off");
  const given = /^Bearer (\S+)$/i.exec(headerValue(request, "authorization") ?? "")?.[1];
  // Equal-length digests, so the comparison reveals neither the length nor a matching prefix.
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  if (given === undefined || !timingSafeEqual(digest(given), digest(expected))) {
    throw new UnauthorizedException();
  }
}

/**
 * Global deny-by-default guard. A route must declare @Public(), @Authenticated(), @Roles(...) or
 * @WorkerOnly(); anything else is refused with 403. Roles are read from the database on every request, so a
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
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_RULE, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!rule) throw new ForbiddenException("No access rule");
    if (rule.kind === "public") return true;

    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (rule.kind === "worker") {
      assertWorker(request, this.config.WORKER_API_TOKEN);
      return true;
    }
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
