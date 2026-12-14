import { Module } from "@nestjs/common";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import {
  DEFAULT_LOGIN_RATE_LIMIT,
  LOGIN_RATE_LIMIT_OPTIONS,
  LoginRateLimiter,
} from "./login-rate-limiter.service";
import { PasswordService } from "./password.service";

@Module({
  controllers: [AuthController],
  providers: [
    PasswordService,
    LoginRateLimiter,
    { provide: LOGIN_RATE_LIMIT_OPTIONS, useValue: DEFAULT_LOGIN_RATE_LIMIT },
    AuthService,
  ],
  exports: [PasswordService],
})
export class AuthModule {}
