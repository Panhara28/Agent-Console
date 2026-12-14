import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AccessGuard } from "./access.guard";
import { CsrfGuard } from "./csrf.guard";
import { SessionResolver } from "./session-resolver.service";

// Global guards run in registration order: the CSRF check first, then access rules.
@Module({
  providers: [
    SessionResolver,
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
  ],
  exports: [SessionResolver],
})
export class AccessModule {}
