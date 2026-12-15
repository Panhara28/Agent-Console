import { Prisma } from "../generated/prisma/client";

/** MySQL ER_LOCK_DEADLOCK: InnoDB rolled this transaction back to break a deadlock. */
const MYSQL_DEADLOCK = "1213";
/** MySQL ER_LOCK_WAIT_TIMEOUT: a statement waited innodb_lock_wait_timeout for a row lock. */
const MYSQL_LOCK_WAIT_TIMEOUT = "1205";

/** The MySQL error number behind a Prisma error raised by the MariaDB driver adapter, if any. */
function mysqlErrorCode(err: Prisma.PrismaClientKnownRequestError): string | undefined {
  const meta = err.meta as
    { driverAdapterError?: { cause?: { originalCode?: unknown } } } | undefined;
  const code = meta?.driverAdapterError?.cause?.originalCode;
  return code === undefined || code === null ? undefined : String(code);
}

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
  return mysqlErrorCode(err) === MYSQL_DEADLOCK;
}

/**
 * True when a statement gave up waiting for a row lock (MySQL 1205, after
 * LOCK_WAIT_TIMEOUT_SECONDS). Detected from the driver's error number, because Prisma wraps it
 * differently: P2010 from a raw query, P2039 from a model query (both measured). Never retried:
 * the transaction holding the lock is still running.
 */
export function isLockWaitTimeout(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    mysqlErrorCode(err) === MYSQL_LOCK_WAIT_TIMEOUT
  );
}

/**
 * True for Prisma's P2028: the interactive transaction ran past its timeout, or no pool
 * connection was free within maxWait (TRANSACTION_OPTIONS). Never retried.
 */
export function isTransactionExpired(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2028";
}

/**
 * Temporary database contention that the client may retry later (503 with Retry-After, see
 * DatabaseBusyFilter): a lock wait timeout, an expired transaction, or a deadlock / write
 * conflict that is still failing when it leaves the service (all retryOnWriteConflict attempts
 * used, or a path that doesn't retry).
 */
export function isDatabaseBusy(err: unknown): boolean {
  return isLockWaitTimeout(err) || isTransactionExpired(err) || isRetryableWriteConflict(err);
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
