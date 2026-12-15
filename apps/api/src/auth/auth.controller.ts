import {
  Body,
  ConflictException,
  ForbiddenException,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  type ChangePasswordRequest,
  ChangePasswordRequestSchema,
  EmptyBodySchema,
  type LoginRequest,
  LoginRequestSchema,
  type MeResponse,
} from "@agent-console/shared";
import {
  AllowPendingPasswordChange,
  Audited,
  Authenticated,
  Public,
} from "../access/access.decorators";
import { clientInfo, type HttpRequest, type HttpResponse } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { AuthService } from "./auth.service";
import { clearSessionCookies, setSessionCookies } from "./cookies";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "../common/tokens";
import { RateLimiterUnavailableError } from "./login-rate-limiter.service";

/** One message for unknown email, wrong password and disabled account. */
export const INVALID_LOGIN_MESSAGE = "Invalid email or password";

@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Audited("auth.login")
  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(
    @Body(new ZodValidationPipe(LoginRequestSchema)) body: LoginRequest,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<MeResponse> {
    let outcome;
    try {
      outcome = await this.auth.login(body, clientInfo(req));
    } catch (err) {
      if (err instanceof RateLimiterUnavailableError) throw new ServiceUnavailableException();
      throw err;
    }
    switch (outcome.kind) {
      case "ok":
        setSessionCookies(res, outcome.tokens);
        return outcome.user;
      case "rate_limited":
        res.setHeader("Retry-After", String(outcome.retryAfterSeconds));
        throw new HttpException("Too many login attempts", HttpStatus.TOO_MANY_REQUESTS);
      case "invalid":
        throw new UnauthorizedException(INVALID_LOGIN_MESSAGE);
    }
  }

  /**
   * Public because it authenticates with the refresh cookie, not the access cookie (which has
   * usually expired by the time the client refreshes). The body must be `{}`.
   */
  @Public()
  @Audited("auth.refresh")
  @Post("refresh")
  @HttpCode(HttpStatus.NO_CONTENT)
  async refresh(
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<void> {
    const outcome = await this.auth.refresh(req.cookies?.[REFRESH_COOKIE], clientInfo(req));
    if (outcome.kind === "ok") {
      setSessionCookies(res, outcome.tokens);
      return;
    }
    clearSessionCookies(res);
    throw new UnauthorizedException();
  }

  /**
   * Public so it works when the access token has expired; it finds the session from the cookies
   * itself. Always answers 204 and clears both cookies. The body must be `{}`.
   */
  @Public()
  @Audited("auth.logout")
  @Post("logout")
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Body(new ZodValidationPipe(EmptyBodySchema)) _body: Record<string, never>,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<void> {
    await this.auth.logout(
      { accessToken: req.cookies?.[ACCESS_COOKIE], refreshToken: req.cookies?.[REFRESH_COOKIE] },
      clientInfo(req),
    );
    clearSessionCookies(res);
  }

  /**
   * Changes the caller's own password. Needs the current password (a wrong one is 403, not 401,
   * so clients don't mistake it for an expired session). Success revokes every session of the
   * user, including this one, and answers with new cookies.
   */
  @Authenticated()
  @AllowPendingPasswordChange()
  @Audited("user.password_changed")
  @Post("password")
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @Body(new ZodValidationPipe(ChangePasswordRequestSchema)) body: ChangePasswordRequest,
    @Req() req: HttpRequest,
    @Res({ passthrough: true }) res: HttpResponse,
  ): Promise<void> {
    // AccessGuard has set req.auth for every @Authenticated route.
    const auth = req.auth;
    if (!auth) throw new UnauthorizedException();
    let outcome;
    try {
      outcome = await this.auth.changePassword(auth.userId, body, clientInfo(req));
    } catch (err) {
      if (err instanceof RateLimiterUnavailableError) throw new ServiceUnavailableException();
      throw err;
    }
    switch (outcome.kind) {
      case "ok":
        setSessionCookies(res, outcome.tokens);
        return;
      case "rate_limited":
        res.setHeader("Retry-After", String(outcome.retryAfterSeconds));
        throw new HttpException("Too many attempts", HttpStatus.TOO_MANY_REQUESTS);
      case "bad_password":
        throw new ForbiddenException("Current password is incorrect");
      case "conflict":
        throw new ConflictException("The password was changed by another request");
      case "invalid":
        throw new UnauthorizedException();
    }
  }

  @Authenticated()
  @AllowPendingPasswordChange()
  @Get("me")
  me(@Req() req: HttpRequest): MeResponse {
    // AccessGuard has set req.auth for every @Authenticated route.
    const auth = req.auth;
    if (!auth) throw new UnauthorizedException();
    return {
      id: auth.userId,
      email: auth.email,
      role: auth.role,
      mustChangePassword: auth.mustChangePassword,
    };
  }
}
