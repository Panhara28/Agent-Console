import { Global, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { IdempotencyInFlightFilter } from "./idempotency-in-flight.filter";
import { IdempotencyService } from "./idempotency.service";

@Global()
@Module({
  providers: [IdempotencyService, { provide: APP_FILTER, useClass: IdempotencyInFlightFilter }],
  exports: [IdempotencyService],
})
export class IdempotencyModule {}
