import { type ArgumentsHost, Catch, HttpStatus, Injectable, Logger } from "@nestjs/common";
import { BaseExceptionFilter, HttpAdapterHost } from "@nestjs/core";
import { Prisma } from "../generated/prisma/client";
import {
  isLockWaitTimeout,
  isRetryableWriteConflict,
  isTransactionExpired,
} from "./write-conflict";

/** Seconds a client should wait before retrying after a 503 for database contention. */
export const DATABASE_BUSY_RETRY_AFTER_SECONDS = 2;

export const DATABASE_BUSY_BODY = {
  statusCode: HttpStatus.SERVICE_UNAVAILABLE,
  error: "Service Unavailable",
  message: "The database is busy, try again",
} as const;

type BusyReason = "lock_wait_timeout" | "transaction_expired" | "write_conflict";

function busyReason(err: Prisma.PrismaClientKnownRequestError): BusyReason | undefined {
  if (isLockWaitTimeout(err)) return "lock_wait_timeout";
  if (isTransactionExpired(err)) return "transaction_expired";
  if (isRetryableWriteConflict(err)) return "write_conflict";
  return undefined;
}

/** The matched route template (e.g. "/users/:id/enable"), never the URL with ids or a query. */
function routeTemplate(request: { route?: { path?: unknown } }): string {
  return typeof request.route?.path === "string" ? request.route.path : "(unmatched)";
}

/**
 * Answers temporary database contention with 503 and Retry-After instead of a 500: a statement
 * that gave up waiting for a row lock (MySQL 1205, after LOCK_WAIT_TIMEOUT_SECONDS), an expired
 * interactive transaction or no free connection (P2028), and a deadlock or write conflict still
 * failing after retryOnWriteConflict. The transaction was rolled back, so nothing was written.
 * Every other error goes to Nest's default handler unchanged (other Prisma errors stay 500).
 *
 * The warning names the method, the route template and the error code only: never SQL,
 * parameters, the error message, the body, headers or cookies.
 */
@Catch(Prisma.PrismaClientKnownRequestError)
@Injectable()
export class DatabaseBusyFilter extends BaseExceptionFilter {
  private readonly logger = new Logger("DatabaseBusy");

  constructor(private readonly adapterHost: HttpAdapterHost) {
    super();
  }

  override catch(err: Prisma.PrismaClientKnownRequestError, host: ArgumentsHost): void {
    const reason = host.getType() === "http" ? busyReason(err) : undefined;
    if (reason === undefined) {
      super.catch(err, host);
      return;
    }
    const http = host.switchToHttp();
    const request = http.getRequest<{ method: string; route?: { path?: unknown } }>();
    const response: unknown = http.getResponse();
    // Only these two strings are logged, never the request itself.
    const method = request.method;
    const route = routeTemplate(request);
    this.logger.warn(`503 ${reason} (${err.code}) on ${method} ${route}`);
    const adapter = this.adapterHost.httpAdapter;
    if (adapter.isHeadersSent(response)) {
      // A response already under way (e.g. a stream) can't become a 503: end it, as Nest's
      // default handler does.
      adapter.end(response);
      return;
    }
    adapter.setHeader(response, "Retry-After", String(DATABASE_BUSY_RETRY_AFTER_SECONDS));
    adapter.reply(response, DATABASE_BUSY_BODY, HttpStatus.SERVICE_UNAVAILABLE);
  }
}
