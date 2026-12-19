import { IDEMPOTENCY_IN_FLIGHT } from "@agent-console/shared";
import { ApiError } from "@/lib/api";

const ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 10;

/** Whether the request may or may not have been applied, so only the same key may be sent again. */
export function isUnsettled(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true; // The connection dropped.
  if (error.status === 409) return error.code === IDEMPOTENCY_IN_FLIGHT;
  return error.status === 502 || error.status === 503 || error.status === 504;
}

const sleep = (seconds: number) => new Promise((done) => setTimeout(done, seconds * 1000));

/** Sends a request that carries an Idempotency-Key, again for as long as its fate is unknown. */
export async function sendWithRetry<T>(send: () => Promise<T>, wait = sleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (attempt === ATTEMPTS || !isUnsettled(error)) throw error;
      const after = error instanceof ApiError ? error.retryAfterSeconds : undefined;
      await wait(Math.min(after ?? attempt, MAX_WAIT_SECONDS));
    }
  }
}
