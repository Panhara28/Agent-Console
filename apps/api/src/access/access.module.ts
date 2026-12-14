import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AccessGuard } from "./access.guard";
import { SessionResolver } from "./session-resolver.service";

@Module({
  providers: [SessionResolver, { provide: APP_GUARD, useClass: AccessGuard }],
  exports: [SessionResolver],
})
export class AccessModule {}
