import { type ArgumentsHost, Catch, type ExceptionFilter, Injectable } from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { IdempotencyInFlightException } from "./idempotency.errors";

/** Seconds a client should wait before retrying with the same key. */
export const IDEMPOTENCY_RETRY_AFTER_SECONDS = 2;

/** Adds Retry-After, which Nest's default handler can't. */
@Catch(IdempotencyInFlightException)
@Injectable()
export class IdempotencyInFlightFilter implements ExceptionFilter<IdempotencyInFlightException> {
  constructor(private readonly adapterHost: HttpAdapterHost) {}

  catch(err: IdempotencyInFlightException, host: ArgumentsHost): void {
    const response: unknown = host.switchToHttp().getResponse();
    const adapter = this.adapterHost.httpAdapter;
    if (adapter.isHeadersSent(response)) {
      // As DatabaseBusyFilter does: a response already under way can only be ended.
      adapter.end(response);
      return;
    }
    adapter.setHeader(response, "Retry-After", String(IDEMPOTENCY_RETRY_AFTER_SECONDS));
    adapter.reply(response, err.getResponse(), err.getStatus());
  }
}
