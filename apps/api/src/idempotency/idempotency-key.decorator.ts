import { createParamDecorator, type ExecutionContext } from "@nestjs/common";
import { IDEMPOTENCY_KEY_HEADER, IdempotencyKeySchema } from "@agent-console/shared";
import { headerValue, type HttpRequest } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";

const pipe = new ZodValidationPipe(IdempotencyKeySchema);

/**
 * The request's validated Idempotency-Key; 400 when it's missing or not a UUID. Nest's own
 * @Headers() can't take a validation pipe, so the route scan refuses it.
 */
export const RequiredIdempotencyKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string =>
    pipe.transform(
      headerValue(context.switchToHttp().getRequest<HttpRequest>(), IDEMPOTENCY_KEY_HEADER),
    ),
);
