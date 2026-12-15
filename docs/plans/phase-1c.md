# Phase 1c plan: user management

Status: **approved** (2026-12-14), with decisions 1–9 as proposed and the additions marked _(added at approval)_.
Branch: `feat/phase-1c-user-management`. Builds on Phase 1b (#3, `2c504a0`).

## Goal

Admins can list users, create users, change a user's role, and disable or re-enable accounts. Any signed-in user can change their own password if they give the current one. No one can change their own role or disable themselves. There is always at least one active admin, even when two admins act on each other at the same moment. Every change is audited in the same transaction as the change itself.

No new dependency, no Prisma schema change and no migration.

## Acceptance criteria

API e2e tests (real MySQL and Redis) cover:

1. `GET /users`, `POST /users`, `PATCH /users/:id/role`, `POST /users/:id/disable` and `POST /users/:id/enable`:
   - 401 without a session
   - 403 for viewer, operator and approver
   - 2xx for admin
   - no `passwordHash` in any response
2. Create user:
   - the email is stored normalised
   - a duplicate in any spelling (case, fullwidth, spaces) gets 409 and writes nothing
   - a weak password or extra fields get 400
   - the new user can log in
   - one `user.created` row is written
3. Role change:
   - writes `user.role_changed` with `{from,to}`
   - takes effect on the user's next request using the same cookie
   - changing your own role gives 403; demoting the last active admin gives 409
4. Disable:
   - revokes all the user's sessions in the same transaction (old access cookie gets 401, refresh gets 401)
   - writes `user.disabled` with `{sessionsRevoked}`
   - disabling yourself gives 403; disabling the last active admin gives 409
   - enable lets the user log in again but brings back no old session
5. **Concurrency:**
   - With exactly two active admins A and B, run in parallel: A demotes B while B demotes A; A disables B while B disables A; and the mixed case.
   - In every case exactly one request succeeds, exactly one active admin is left, and exactly one success audit row is written.
   - A deterministic test holds the admin lock in a test transaction and shows the request waits, then gets 409.
6. Self password change:
   - a wrong current password gets 403 and writes `user.password_change_failed`
   - the 6th attempt in a window gets 429 with `Retry-After`
   - on success, every session of the user is revoked (including the current one) and the response sets new cookies; the old cookies get 401 and the new ones work
   - `user.password_changed` is written
7. The log-hygiene canary covers the password-change body **and `POST /users`** _(added at approval)_: the admin-supplied password must never appear in logs, in any response body or header, or in **audit metadata** (the canary also reads the audit rows written during the test).
8. Email collation pin: the database treats no two distinct emails that pass the shared email schema as equal (see decision 5).

## Decisions

| #   | Decision                                                  | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1a  | Does disabling revoke sessions?                           | **Yes, in the same transaction** (`revokedReason: "user_disabled"`, count in the audit metadata). Re-enabling never brings old sessions back, and a stolen refresh token stays dead.                                                                                                                                                                                                                                                                                                 |
| 1b  | Does a role change revoke sessions?                       | **No.** `SessionResolver` reads `user.role` from the database on every request, so the change applies on the next request. Nothing about the role is in the session or cookie.                                                                                                                                                                                                                                                                                                       |
| 2   | "Sessions per user" follow-up                             | **Out of this phase.** The password change already gives "sign out everywhere". Moves to its own small phase with the Phase 4 account-settings UI.                                                                                                                                                                                                                                                                                                                                   |
| 3   | Create-user password flow                                 | **The admin sets the initial password** (`NewPasswordSchema`) and hands it over outside the app. **No forced change on first login** in this phase: it needs a `mustChangePassword` column (schema change). It is the next priority after 1c (see follow-ups).                                                                                                                                                                                                                       |
| 4   | Rate limiting and re-auth for self password change        | **Current password plus a Redis limit of 5 attempts per user id per 15 minutes**, every attempt counted, same fixed-window `INCR`/`PEXPIRE NX` as login. Over the limit: 429 with `Retry-After`, no argon2. Redis down: 503 (fails closed). Wrong current password: **403, not 401**, so the web client doesn't treat it as an expired session. Success resets the bucket.                                                                                                           |
| 5   | 1b post-merge LOW #1 (`utf8mb4_unicode_ci` folds accents) | **Fix in the application, no migration.** For lowercased, trimmed ASCII without spaces, `unicode_ci` equality equals binary equality. Add a shared `EmailSchema` with its **own** explicit ASCII-only regex (not zod's default) and use it for login, create user and the create-admin CLI. An e2e test pins that the collation doesn't merge accepted characters (`a.b`/`ab`, `a-b`, `a_b`, `a+b`, `a'b`). **If that test fails, stop and ask** before any `utf8mb4_bin` migration. |
| 6   | Status codes for refused actions                          | Self role change or self disable: **403**. Last active admin: **409**. Unknown id: **404**. No-op (same role, already disabled or enabled): **200 with no audit row**. Duplicate email on create: **409** (admin-only, so revealing existence is acceptable); checked by lookup and by catching `P2002`.                                                                                                                                                                             |
| 7   | Keep or rotate the current session on password change     | **Rotate.** Revoke all the user's sessions (`revokedReason: "password_change"`), create a new session and set new cookies, in the same transaction.                                                                                                                                                                                                                                                                                                                                  |
| 8   | Last-admin rule under concurrency                         | **Explicit row lock** (`SELECT … FOR UPDATE`) in an interactive transaction, not SERIALIZABLE plus retry: the second request waits deterministically instead of relying on deadlock detection.                                                                                                                                                                                                                                                                                       |
| 9   | List users: pagination and filters                        | Strict query `{ cursor?: uuid, limit 1–100 (default 50), role?, status?: "active" \| "disabled" }`, ordered by `id asc` (uuid v7) with an exclusive `gt` cursor. Returns `{ items, nextCursor }`, validated with the shared schema. No email search.                                                                                                                                                                                                                                 |

## Design

### Shared contracts (`packages/shared`)

- `auth.ts`:
  - `EmailSchema` = `z.string().max(320).transform(normalizeEmail).pipe(z.string().max(254).regex(ASCII_EMAIL))`, with `ASCII_EMAIL` an explicit regex constant.
  - `LoginRequestSchema` uses it.
  - `ChangePasswordRequestSchema` (strict): `{ currentPassword: string 1–128, newPassword: NewPasswordSchema }`, refined so the new password differs from the current one. Messages never echo either value.
- New `users.ts`: `UserIdParamSchema` (`z.uuid()`), `UserSummarySchema` (strict: `{ id, email, role, disabledAt: string|null, createdAt }`), `UserListQuerySchema`, `UserPageSchema`, `CreateUserRequestSchema` (strict: `{ email: EmailSchema, role: RoleSchema, password: NewPasswordSchema }`), `ChangeRoleRequestSchema` (strict: `{ role }`).
- `audit.ts`, new actions: `user.role_changed`, `user.disabled`, `user.enabled`, `user.password_changed`, `user.password_change_failed` (metadata `{ reason: "bad_password" | "rate_limited" }`; `rate_limited` written once per window). `user.created` is reused with actor `{type:"user", id: adminId}`.
- Metadata keys must not match `SENSITIVE_KEY` in `audit.service.ts`. Use `from`, `to`, `role`, `sessionsRevoked`, `reason`. No emails or passwords in audit metadata.

### Session helpers (refactor)

Move `createSession` out of `AuthService` into `apps/api/src/auth/sessions.ts` as functions taking a `tx`: `createSession(tx, userId, client, now)` and `revokeUserSessions(tx, userId, reason, now)` (`updateMany where { userId, revokedAt: null }`, returns the count). Move the `P2034` retry to `apps/api/src/common/write-conflict.ts`.

### Active-admin lock (`apps/api/src/users/admin-lock.ts`)

```ts
// First statement of the transaction. Tagged template, no Unsafe.
const admins = await tx.$queryRaw<{ id: string }[]>`
  SELECT id FROM \`User\` WHERE role = 'admin' AND disabledAt IS NULL ORDER BY id FOR UPDATE`;
```

Role change and disable run in `prisma.$transaction(fn)` (REPEATABLE READ):

1. Self check (`actor.userId === id` → 403) before the transaction.
2. Lock the active admins. Without an index on `role`, InnoDB scans the clustered index and locks rows in primary-key order, so concurrent transactions queue instead of deadlocking. _(Later changed: the `User(role, disabledAt)` index narrows the lock to the admin index range; deadlocks that can then occur are retried. See `apps/api/src/users/admin-lock.ts`.)_ `FOR UPDATE` is a current read, so after waiting it sees the committed result.
3. Re-check that the **actor** is still in the locked admin set; if not, 403.
4. `SELECT id, role, disabledAt … WHERE id = ? FOR UPDATE` for the target; not found → 404.
5. If the change removes an active admin from the set and `admins.length <= 1` → 409.
6. Apply the change with an explicit `select`. Disable also calls `revokeUserSessions(…, "user_disabled")`. Write the audit row on `tx`.
7. Wrap in the shared write-conflict retry (one retry on `P2034`).

Enable doesn't take the lock _(changed in implementation: see below)_. The app DB user already has `UPDATE` on `User`, which `FOR UPDATE` needs; `db-privileges.e2e-spec.ts` gets a check.

### Endpoints (`UsersModule`, every handler `@Roles("admin")`, every input through `ZodValidationPipe`)

- `GET /users`: decision 9. Explicit `select` of `id, email, role, disabledAt, createdAt`.
- `POST /users` (`@Audited("user.created")`): lookup → 409 if it exists; argon2 hash **outside** the transaction; transaction creates the user and writes `user.created` `{role}`; `P2002` → 409; 201 with a `UserSummary`.
- `PATCH /users/:id/role` (`@Audited("user.role_changed")`): the lock flow; 200 with a `UserSummary`.
- `POST /users/:id/disable` (`@Audited("user.disabled")`) and `POST /users/:id/enable` (`@Audited("user.enabled")`): body `EmptyBodySchema`; 200 with a `UserSummary`.

### `POST /auth/password` (`@Authenticated`, `@Audited("user.password_changed")`)

In `AuthController` (it sets cookies). Body: `ChangePasswordRequestSchema`.

1. Count the attempt in the per-user limiter (429 over the limit, audited once per window; 503 if Redis is down).
2. Load `{id, passwordHash}` and verify the current password. Wrong → write `user.password_change_failed`, 403.
3. Hash the new password outside the transaction.
4. One transaction: `updateMany where { id, passwordHash: oldHash }` (count 0 → 409, concurrent change); `revokeUserSessions(…, "password_change")`; `createSession`; write `user.password_changed` `{sessionsRevoked}`.
5. Set the new cookies, reset the limiter bucket, 204.

### Rate limiter

Extend `LoginRateLimiter` with `passwordChangeLimit` (default 5) and `hitPasswordChange(userId)` / `resetPasswordChange(userId)`, key `${prefix}pwchange:{userId}`, reusing the private `hit()` and the injectable prefix.

### Changes made during implementation

- **Check order in `lockForAdminChange`:** the last-admin rule (409) runs before the actor re-check (403). With the order above, an actor who is still an admin acting on a different admin always leaves at least two in the set, so the 409 could never fire and a race loser got 403. Every success path still requires the actor in the locked set.
- **Create and enable re-check the actor inside the transaction** (security review LOW #1). Create takes `FOR SHARE` on the actor row as its first statement. Enable takes the active-admin lock first, in the same order as disable and role change, to avoid a lock-order deadlock (review INFO #6). Both return 403 if the actor stopped being an active admin.
- **Password change's compare-and-swap also requires `disabledAt = null`** (review LOW #2), so a disable during hashing can't leave a session that re-enabling would revive.

## Steps (one commit each, with tests)

1. `feat(shared): user-management contracts and explicit ASCII EmailSchema`. Schemas and audit actions; `LoginRequestSchema` uses `EmailSchema`. Unit tests: accented, fullwidth and extra-field cases, strict schemas, new ≠ current password.
2. `test(api): pin email collation for accepted addresses; create-admin uses EmailSchema`.
3. `refactor(api): extract session issue/revoke helpers and write-conflict retry`. No behaviour change.
4. `feat(api): admin user listing`. Test helpers `sendJson(...)` and `isolateActiveAdmins(prisma, keepIds)` (safe only with `--runInBand` and a `_test` database; documented in the helper). e2e: 401, 403 ×3, filters, pagination, bad cursor 400, no hash.
5. `feat(api): admin create user`. e2e as in criterion 2, plus 400 for an accented email.
6. `feat(api): active-admin lock and role change`. e2e as in criterion 3, plus 404, no-op, sessions kept, a demoted admin's next `/users` call gets 403.
7. `feat(api): disable and enable accounts`. e2e as in criterion 4, plus idempotency and login after enable.
8. `test(api): concurrent admin changes keep one active admin`. Three race pairs ×10 in the test, the lock-holding test, the `FOR UPDATE` privilege check. Run the file 20 times locally before the PR.
9. `feat(api): password-change rate limiter`. Unit tests plus real-Redis tests in `rate-limit.e2e-spec.ts`.
10. `feat(api): change own password`. e2e as in criterion 6, plus a too-short new password (400) and the concurrent-change 409. Extend the log-hygiene canary to `POST /auth/password` **and `POST /users`**, including audit metadata _(added at approval)_.
11. `docs: phase 1c user management`. README endpoint list; `docs/deploy-notes.md` (handing over the initial password, recovering with no active admin via `create-admin`, the short User-table lock); `docs/follow-ups.md` (below); document that **emails are ASCII-only** _(added at approval)_.

## Risks

- **Security-sensitive areas:** self and last-admin checks, the actor re-check, password handling, session revocation, cookie rotation, raw SQL (tagged `$queryRaw` with constants and a bound id only).
- **Lock footprint:** without an index on `role`, the `FOR UPDATE` scan locks every User row and gap for the transaction, briefly blocking session inserts, rehash updates and user creation. Transactions do no argon2 work and last milliseconds; admin changes are rare. The index follows in a separate migration PR right after 1c.
- **Flaky concurrency test:** mitigated by the deterministic lock-holding test and the 20-run check.
- **`isolateActiveAdmins` mutates shared test data:** acceptable only with `--runInBand` and a `_test` database.
- **LOW #1 relies on the collation not merging ASCII:** pinned by a test; a migration is the fallback and needs approval.
- **Lockout by stolen session:** a stolen session can exhaust the password-change limit for 15 minutes. Bounded and audited.
- **Behaviour change:** login uses `EmailSchema`; it accepts the same inputs as before (ASCII-only either way).

## Out of scope

- Sessions per user (list, revoke, revoke-all, revoking the presented session on login).
- Forced password change on first login.
- Admin password reset for other users, email sending or invitations, MFA.
- Deleting users, searching by email, rate limits on admin endpoints, auditing denied (403) requests.
- The web UI (Phase 4), any schema or migration change, `deploy/`, `.env.example`.

## Follow-ups this phase adds

- **Next, right after 1c:** a small migration PR adding an index on `User(role, disabledAt)`, so the admin lock doesn't scan and lock the whole table _(added at approval)_.
- **Next priority after that:** forced password change on first login (`mustChangePassword` on admin-created users; sessions limited to `/auth/me`, `/auth/password` and `/auth/logout` until changed). Schema change _(added at approval)_.
- Sessions per user (with the Phase 4 settings UI).
- Binary collation on `User.email` if the app ever accepts non-ASCII (internationalised) email addresses.
- From the 1b post-merge review: a separate minimum IPv6 prefix for `TRUST_PROXY` (LOW #2); a forced-deadlock test that Prisma 7 + the MariaDB adapter maps 1213/1205 to `P2034` (INFO #3); folding hex IPv4-mapped addresses (INFO #4).

## Environment

No new variables. `ci.yml` needs no change.
