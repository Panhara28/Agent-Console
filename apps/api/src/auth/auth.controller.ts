import {
  Body,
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
import { type LoginRequest, LoginRequestSchema, type MeResponse } from "@agent-console/shared";
import { Audited, Authenticated, Public } from "../access/access.decorators";
import { clientInfo, type HttpRequest, type HttpResponse } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { AuthService } from "./auth.service";
import { setSessionCookies } from "./cookies";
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

  @Authenticated()
  @Get("me")
  me(@Req() req: HttpRequest): MeResponse {
    // AccessGuard has set req.auth for every @Authenticated route.
    const auth = req.auth;
    if (!auth) throw new UnauthorizedException();
    return { id: auth.userId, email: auth.email, role: auth.role };
  }
}
