# Plan: bound row-lock waits and answer 503 (fix/lock-wait-timeout)

Status: approved (decisions 1–6, including mapping exhausted deadlock retries to 503), with the
log-hygiene addition below. Follow-up from `docs/follow-ups.md` ("Bound how long a request waits
for a row lock"), measured in PR #7.

No schema change, no migration, no new dependency, no new environment variable. Public API
change: these failures answer 503 instead of 500.

## Problem (measured, MySQL 8.4)

A request queued behind a held row lock waits until `innodb_lock_wait_timeout` (server default
50 s) and answers 500 (P2010 / 1205). Prisma's interactive-transaction timeout (5 s default) only
fails the transaction's next query (P2028, also 500); it does not interrupt a query blocked on a
lock. Affects every `FOR UPDATE` / `FOR SHARE` path: create, role change, disable, enable, login,
password change (and refresh / logout row locks).

## Decisions

1. **Scope: every connection of the API's pool.** `innodb_lock_wait_timeout` is a session
   variable, so it lives on the pooled connection; setting it inside some transactions would
   leak to whatever reuses the connection. Set through the driver's per-connection session
   variables, it also bounds refresh, logout and the `create-admin` CLI. The server default and
   the migration connection are unchanged. The app's value always wins over one in
   `DATABASE_URL`.
2. **3 s lock wait; Prisma transaction options pinned to their current defaults** (`timeout`
   5000 ms, `maxWait` 2000 ms). Constants, not env vars. A unit test enforces lock wait <
   transaction timeout.
3. **Mapped to 503:** MySQL 1205 (detected from the driver error code, whatever Prisma code wraps
   it); Prisma P2028 (transaction expired, or no connection within `maxWait`); a deadlock or
   write conflict still failing after all `retryOnWriteConflict` attempts. Everything else is
   unchanged.
4. **A narrow global exception filter** (`DatabaseBusyFilter`, `APP_FILTER`): catches Prisma
   errors only, maps the cases above, delegates everything else to Nest's default handler. Logs a
   warning with method, route and error code only: never SQL, parameters, the error message, the
   body, headers or cookies.
5. **Response:** Nest's standard 503 body `{ statusCode: 503, error: "Service Unavailable",
message: "The database is busy, try again" }` and `Retry-After: 2`. No shared-contract
   change.
6. **P2028 is covered by unit tests**; there is no deterministic e2e trigger once the lock wait
   is the shorter bound. 1205 is covered end to end.

## Steps

1. Measure: the error Prisma throws for 1205 from a raw `FOR UPDATE` and from a model
   `updateMany`; that the session variable reaches pooled connections.
2. `PrismaService`: session variable and pinned transaction options; unit tests (URL carries
   the value, a `DATABASE_URL` value is overridden, the invariant).
3. Error helpers in `write-conflict.ts` (`isLockWaitTimeout`, `isTransactionExpired`, exhausted
   write conflicts); unit tests, including that 1205 and P2028 are never retried.
4. `DatabaseBusyFilter`: unit tests for each mapped error and for pass-through (other Prisma
   errors stay 500, `HttpException`s keep their status).
5. `lock-wait-timeout.e2e-spec.ts`: role change, disable, enable (admin lock held), create
   (actor row held), login and password change (user row held). Each: ends in ≥ 2.9 s and
   < 4.5 s, 503 with `Retry-After`, no `Set-Cookie`; after releasing the holder, nothing was
   written (no session, no refresh token, no audit row, target row unchanged, sessions not
   revoked, user count unchanged).
   **Addition:** the log-hygiene canary covers a 503 (login with the row lock held): the canary
   password and cookies appear neither in the filter's warning log nor in the response.
6. Docs: deploy notes, follow-ups ticked, this plan.
7. Full checks and API e2e; 20 runs each of the concurrency, deadlock and parallel-refresh tests
   and the new spec; security review of the full diff; push; draft PR.

## Stop conditions

- The session variable can't be applied without a dependency or a server change.
- A model-query 1205 can't be told apart reliably.
- Any existing test would have to be weakened.

## Notes

- A login that gets 503 has already counted toward the login rate limiter (Redis), as before.
  The lock is taken only after the password verified, so a 503 reveals nothing exploitable.
- Worst case for a request that keeps deadlocking: about 3 attempts × (`maxWait` 2 s + `timeout` 5 s) ≈ 21 s, plus jitter (corrected after the security review; the first draft said 3 × 5 s). Before, each lock wait alone could take 50 s. The reverse proxy's read timeout must exceed this (`docs/deploy-notes.md`).
