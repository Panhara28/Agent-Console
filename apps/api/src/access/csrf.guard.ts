import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { headerValue, type HttpRequest } from "../common/http";
import { SKIP_CSRF } from "./access.decorators";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence for cookie-authenticated, state-changing requests (BUILD_PROMPT 5.7):
 * - the Origin header must exactly match one of WEB_ORIGIN (403 otherwise, including when missing)
 * - the body must be declared as application/json (415 otherwise). Browsers can't send that
 *   cross-site without a CORS preflight, which only WEB_ORIGIN passes.
 * Together with SameSite=Strict cookies this blocks cross-site form posts and fetches.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly allowedOrigins: ReadonlySet<string>;

  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.allowedOrigins = new Set(config.WEB_ORIGIN);
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<HttpRequest>();
    if (SAFE_METHODS.has(request.method.toUpperCase())) return true;
    if (
      this.reflector.getAllAndOverride<boolean>(SKIP_CSRF, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }

    const origin = headerValue(request, "origin");
    if (!origin || !this.allowedOrigins.has(origin)) {
      throw new ForbiddenException("Origin not allowed");
    }
    const contentType = headerValue(request, "content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new UnsupportedMediaTypeException("Content-Type must be application/json");
    }
    return true;
  }
}
