import { Prisma } from "../generated/prisma/client";

/** MySQL ER_LOCK_DEADLOCK: InnoDB rolled this transaction back to break a deadlock. */
const MYSQL_DEADLOCK = "1213";

export interface WriteConflictRetryOptions {
  /** Total tries, including the first. */
  attempts: number;
  /** Upper bound of the random delay before retry n (1-based) is `n * maxJitterMs`. */
  maxJitterMs: number;
  /** Injectable for tests. */
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

export const DEFAULT_WRITE_CONFLICT_RETRY: WriteConflictRetryOptions = {
  attempts: 3,
  maxJitterMs: 25,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
};

/**
 * True for a transaction InnoDB rolled back because of a deadlock or write conflict, which is
 * safe to run again from the start:
 * - P2034: Prisma's write-conflict/deadlock code for model queries.
 * - P2010 whose driver error is MySQL 1213: the same deadlock raised inside a raw query (the
 *   admin lock is a `$queryRaw ... FOR UPDATE`). Prisma 7 with the MariaDB adapter reports it
 *   this way, not as P2034 (measured; see test/write-conflict-retry.e2e-spec.ts).
 * Lock wait timeouts (1205) are not retried: the other transaction is still running.
 */
export function isRetryableWriteConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === "P2034") return true;
  if (err.code !== "P2010") return false;
  const meta = err.meta as
    { driverAdapterError?: { cause?: { originalCode?: unknown } } } | undefined;
  return String(meta?.driverAdapterError?.cause?.originalCode ?? "") === MYSQL_DEADLOCK;
}

/**
 * Runs a whole interactive transaction again when InnoDB rolled it back for a deadlock or write
 * conflict, up to `attempts` tries, with a random delay (jitter) before each retry so two
 * requests that deadlocked don't collide again in lockstep. Each try is a fresh transaction, so
 * it sees what the winner committed, and nothing from a rolled-back try (audit rows included)
 * survives. Any other error, or the last conflict, is rethrown.
 */
export async function retryOnWriteConflict<T>(
  run: () => Promise<T>,
  options: WriteConflictRetryOptions = DEFAULT_WRITE_CONFLICT_RETRY,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= options.attempts || !isRetryableWriteConflict(err)) throw err;
      await options.sleep(Math.floor(options.random() * options.maxJitterMs * attempt));
    }
  }
}
