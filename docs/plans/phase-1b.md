# Phase 1b plan: API auth

Status: **approved** (2026-12-14), with the defaults for decisions 1–4 and the notes below.
Branch: `feat/phase-1b-api-auth`. Builds on Phase 1a (PR #2).

## Goal

Email and password login (argon2id), opaque-token sessions in `__Host-` cookies, atomic refresh rotation with reuse detection, logout, `GET /auth/me`, an admin-only `GET /audit-logs`, a Redis login rate limit, a `create-admin` CLI and a `/ready` endpoint. Every state change is audited in the same transaction as the change.

## Acceptance criteria

API e2e tests (real MySQL and Redis) cover:

1. Login, refresh, logout and role denial, with audit rows written for each.
2. Refresh replay: reusing a rotated refresh token returns 401, revokes the whole session (in the database), makes the legitimately rotated tokens stop working, and writes `auth.refresh_reuse_detected`.
3. Parallel refresh: two concurrent refreshes with the same token give exactly one success, and the session ends up revoked.
4. The rate limiter's email bucket uses the same normalisation as the account lookup: `ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ` shares the bucket with `admin@example.com`.
5. Cookie attributes: `__Host-` names, HttpOnly, Secure, SameSite=Strict, Path=/, no Domain, correct Max-Age.
6. No request headers, cookies or passwords appear in logs or responses (canary test).

No Prisma schema change or migration is needed: the 1a schema has every field used here.

## Decisions

| #   | Decision                                                                                       | Choice                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The `User.email` collation is case- and accent-insensitive, but `normalizeEmail` keeps accents | **Look the user up first.** Key the email bucket on `sha256(user.email)` (the stored, already normalised value) when the account exists, and on `sha256(normalizeEmail(input))` when it doesn't. Every variant that reaches one account shares one bucket. **The dummy-hash timing is kept on this path:** an unknown email still runs argon2 verify against the dummy hash, so known and unknown emails take the same time. |
| 2   | Concurrent refreshes from two tabs                                                             | **No grace window.** Reuse revokes the session. Phase 4 makes the web client refresh single-flight across tabs (follow-up).                                                                                                                                                                                                                                                                                                  |
| 3   | Redis unavailable                                                                              | **Login fails closed** with 503 and a generic body.                                                                                                                                                                                                                                                                                                                                                                          |
| 4   | `/ready`                                                                                       | **Included**, as a separate commit.                                                                                                                                                                                                                                                                                                                                                                                          |

## Design

### Tokens and cookies

- Access and refresh tokens are 32 random bytes (base64url). Only their SHA-256 is stored.
- Cookies: `__Host-ac_at` (access) and `__Host-ac_rt` (refresh), with `HttpOnly; Secure; SameSite=Strict; Path=/` and no Domain.
- Lifetimes: access 15 minutes; refresh 7 days; an absolute session limit of 7 days from login with no sliding. A refresh token's `expiresAt` and the access expiry are capped at `session.expiresAt`.
- Cookie `maxAge` is the time left on each expiry. Clearing sets an empty value with the same attributes and `maxAge: 0`.

### Login (`POST /auth/login`, `@Public`, `@Audited("auth.login")`)

1. Validate the body with the strict `LoginRequestSchema` (normalises the email).
2. Per-IP rate limit check (before any database or argon2 work).
3. Look the user up by the normalised email.
4. Per-email rate limit check, keyed as in decision 1.
5. Verify the password with argon2. If the user doesn't exist, verify against the dummy hash (computed once at startup with the same parameters). Then check `disabledAt`.
6. Unknown email, wrong password and disabled user all return the same 401.
   - Write `auth.login_failed`: the target is the user when the email is known, with metadata `{ reason: "bad_password" | "disabled" }`.
   - For an unknown email there is no target, and nothing about the email is stored.
7. On success, in one transaction:
   - rehash if `needsRehash`
   - create the session and the refresh token
   - write `auth.login`
   - then delete the email bucket, set the cookies, and return `MeResponse`

argon2id parameters: m=19456 KiB, t=2, p=1.

### Rate limit (Redis)

- Two buckets: per IP (20 attempts per 15 minutes) and per email (5 per 15 minutes). Every attempt counts, not only failures.
- `INCR` and `PEXPIRE … NX` in one MULTI, so the window is fixed and repeated attempts can't extend a lockout.
- Over the limit gives 429 with `Retry-After`, and argon2 doesn't run.
- Keys: `rl:login:ip:{ip}` and `rl:login:email:{sha256}`. No plain email is ever stored in Redis. The prefix is injectable so tests can isolate their keys.
- `auth.login_rate_limited` is audited once per bucket per window (when the count first reaches limit + 1), with metadata `{ scope }` and no email.

### Refresh (`POST /auth/refresh`, `@Public`, `@Audited("auth.refresh")`)

Authenticated by the refresh cookie and done in one interactive transaction. The transaction returns its outcome instead of throwing, so a revocation commits before the 401 is sent.

- No cookie or an unknown token: 401, clear the cookies, no audit row.
- Session revoked or expired, token expired, or user disabled: 401 and clear the cookies.
- Token already rotated, or `updateMany({ where: { id, rotatedAt: null } })` returns `count === 0`:
  - revoke the session (`revokedReason: "refresh_reuse"`)
  - write `auth.refresh_reuse_detected`
  - commit, then return 401 and clear the cookies
- Otherwise:
  - issue a new refresh token
  - replace the session's `accessTokenHash` and `accessExpiresAt`, so the old access token stops working
  - write `auth.refresh`
  - set the cookies and return 204
- A Prisma `P2034` (deadlock or write conflict) retries the transaction once; the losing request then sees the token as rotated and takes the reuse path.

### Logout (`POST /auth/logout`, handler-level `@Public`, `@Audited("auth.logout")`)

- Finds the session by the access-cookie hash, ignoring access expiry, or else by an unrotated refresh token. This means logout works with an expired access token.
- If a live session is found, it is revoked (`revokedReason: "logout"`) and `auth.logout` is written in one transaction.
- Always returns 204 and clears both cookies. When no session was found, no audit row is written.

### Other endpoints

- `GET /auth/me` (`@Authenticated`): `MeResponse`.
- `GET /audit-logs` (`@Roles("admin")`):
  - strict query `{ cursor?, limit? (1–100, default 50) }`
  - ordered by `id desc` with an explicit `select` that leaves out `userAgent`
  - returns `{ items, nextCursor }`, validated with the shared `AuditLogPageSchema`
- `GET /ready` (`@Public`): MySQL `SELECT 1` and Redis `PING`, with 2 s timeouts. Returns 200 `{status:"ok"}` or 503 `{status:"unavailable"}`, with no error details.
- refresh and logout take an empty strict JSON body (`{}`): CsrfGuard requires JSON and Origin, and the route scan requires every body to be validated.

### create-admin CLI

- `pnpm --filter api admin:create`. It reads `DATABASE_URL`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` from the environment.
- The email is normalised, and the password must be 12 to 128 characters (shared `NewPasswordSchema`).
- It refuses an existing email, including variants the database collation treats as equal.
- It writes the user and the `user.created` audit row (system actor `cli:create-admin`) in one transaction, and prints only the new user id. There is never a default password.

### Redis

- A global module with a lazy ioredis client (`lazyConnect`, `maxRetriesPerRequest: 1`, `connectTimeout: 5000`), closed on shutdown.
- `REDIS_URL` is required: `redis://` or `rediss://`, and production requires a password.

### Never logging headers, cookies or requests

1. No request-logging middleware. Token values never go into exception messages.
2. An ESLint rule in `src/**` blocks passing `req`, `request`, `res`, `response`, `headers`, `cookies` or `rawHeaders` to `log`, `error`, `warn`, `debug`, `verbose` or `fatal`. It is unit-tested with ESLint's `Linter` API.
3. A canary e2e test captures the Nest logger, stdout and stderr. It sends recognisable cookie, password and Origin values through each kind of request:
   - a bad login
   - a too-long password (400)
   - a 429
   - a refresh reuse
   - logout
   - a route that throws (500)

   It then asserts that no canary value appears in logs or in any response body or header (other than new `Set-Cookie` values).

## Steps (one commit each, with tests)

1. `feat(api): argon2id password service`. Add `argon2@0.45.2` and `ioredis@6.1.1`, plus `argon2` in `onlyBuiltDependencies`. First check that argon2 loads under pnpm 10 and that the frozen install passes the release-age and trust checks; stop and report if not.
2. `feat(shared): auth, audit-page and readiness contracts`: `PASSWORD_MIN_LENGTH`, `NewPasswordSchema`, `EmptyBodySchema`, `auth.login_rate_limited`, `AuditLogQuerySchema`, `AuditLogPageSchema`, `ReadyResponseSchema`.
3. `feat(api): REDIS_URL config and lazy Redis client`.
4. `feat(api): readiness endpoint`.
5. `feat(api): login rate limiter`. Unit tests include the fullwidth key test.
6. `feat(api): login and me`. e2e tests: cookie attributes, identical 401s, audit rows, rehash, 429, the fullwidth and accent variants sharing a bucket, and CSRF and validation errors.
7. `feat(api): refresh token rotation with reuse detection`. e2e tests: rotation, **replay**, **parallel refresh**, refusals, and expiry capping.
8. `feat(api): logout`. e2e tests: logout with a valid access token, and with an expired access token using only the refresh cookie.
9. `feat(api): admin audit-log listing`. e2e tests: 401; **403 for viewer, operator and approver**; 200 for admin; pagination.
10. `feat(api): create-admin CLI`.
11. `test(api): enforce no request/header/cookie logging`: the ESLint rule, the canary e2e test and a throwing probe route.
12. `docs: phase 1b auth`: README, deploy notes (first admin, Redis password, the email lockout risk) and follow-ups.

The parallel-refresh e2e test runs 20 times locally before the PR is opened.

## Risks

- **Native module:** argon2's prebuilt binaries must cover the CI runner (glibc x64) and the future api image (musl if Alpine). Check when the Dockerfile is written.
- **Security-sensitive areas:** token handling, cookie attributes, equal timing, rate-limit bypass, and transaction semantics. The reuse revocation must commit before the 401.
- **Deadlocks under parallel refresh:** handled by one retry on `P2034`. The concurrency test could be flaky.
- **Email lockout as a denial of service:** anyone who knows an email can lock it out of password login for up to 15 minutes by failing 5 attempts. The fixed window keeps it bounded, and the account itself is unaffected. Documented in `docs/deploy-notes.md`.
- **Per-IP limit behind NAT or a wrong `TRUST_PROXY`:** covered in the deploy notes.
- **Audit volume:** about one `auth.refresh` row per active user every 15 minutes. Failed logins are bounded by the rate limits.
- **Breaking change:** the API now needs `REDIS_URL` to start.

## Out of scope

- Phase 1c: admin user management (create users, set roles, disable accounts); changing your own password with the current password required; no changing your own role.
- Listing or revoking your own sessions, password reset by email, MFA.
- The web login UI and single-flight refresh (Phase 4), structured logging and OpenTelemetry (Phase 7).
- `deploy/`, the Dockerfiles, and removing `JWT_*` from `ci.yml` (human-owned).

## Follow-ups this phase adds

- Phase 4: single-flight refresh across browser tabs using the **Web Locks API** (`navigator.locks.request`), so tabs sharing a session never send the same refresh token twice (reuse detection would otherwise log the user out).
- Check argon2 prebuilt binaries in the api Docker image.

## Environment

- `.env.example` already has `REDIS_URL` with a password, so no change is needed. `ADMIN_EMAIL` and `ADMIN_PASSWORD` stay commented out; they are one-off CLI inputs.
- CI already sets `REDIS_URL` for the `api-e2e` job, so `ci.yml` needs no change.
