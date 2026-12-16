import { ConflictException, UnprocessableEntityException } from "@nestjs/common";
import {
  IDEMPOTENCY_IN_FLIGHT,
  IDEMPOTENCY_KEY_REUSED,
  type IdempotencyInFlightError,
  type IdempotencyKeyReusedError,
} from "@agent-console/shared";

/** Answered by IdempotencyInFlightFilter, which adds Retry-After. */
export class IdempotencyInFlightException extends ConflictException {
  constructor() {
    super({
      statusCode: 409,
      error: "Conflict",
      message: "A request with this Idempotency-Key is still running, try again with the same key",
      code: IDEMPOTENCY_IN_FLIGHT,
    } satisfies IdempotencyInFlightError);
  }
}

export class IdempotencyKeyReusedException extends UnprocessableEntityException {
  constructor() {
    super({
      statusCode: 422,
      error: "Unprocessable Entity",
      message: "This Idempotency-Key was already used for a different request",
      code: IDEMPOTENCY_KEY_REUSED,
    } satisfies IdempotencyKeyReusedError);
  }
}
