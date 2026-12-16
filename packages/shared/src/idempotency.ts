import { z } from "zod";

/**
 * Request header for endpoints that start jobs: one UUID per user action, reused on every retry
 * of that action, so a retry after a timeout or a dropped connection can't apply it twice.
 */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

/** Lowercased, so the same UUID in another case is the same key. */
export const IdempotencyKeySchema = z
  .string()
  .uuid()
  .transform((key) => key.toLowerCase());

/** 409 with Retry-After: the first request with this key hasn't finished. Retry with the same key. */
export const IDEMPOTENCY_IN_FLIGHT = "idempotency_in_flight" as const;
/** 422: this key was already used for a different request. Use a new key for a new action. */
export const IDEMPOTENCY_KEY_REUSED = "idempotency_key_reused" as const;

export const IdempotencyInFlightErrorSchema = z
  .object({
    statusCode: z.literal(409),
    error: z.literal("Conflict"),
    message: z.string(),
    code: z.literal(IDEMPOTENCY_IN_FLIGHT),
  })
  .strict();
export type IdempotencyInFlightError = z.infer<typeof IdempotencyInFlightErrorSchema>;

export const IdempotencyKeyReusedErrorSchema = z
  .object({
    statusCode: z.literal(422),
    error: z.literal("Unprocessable Entity"),
    message: z.string(),
    code: z.literal(IDEMPOTENCY_KEY_REUSED),
  })
  .strict();
export type IdempotencyKeyReusedError = z.infer<typeof IdempotencyKeyReusedErrorSchema>;
