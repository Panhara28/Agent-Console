# Plan: forced password change on first login

Status: **approved** (2026-12-15): the migration (stop if MySQL refuses `ALGORITHM=INSTANT`), the `MeResponse` and 403 contract change, and defaults 1c, 6a/6b and 4a. Confirmed: nothing is deployed, so no existing production users need a backfill.
Branch: `feat/forced-password-change`, from `main` at `a40ad5c`. No new dependencies, no infrastructure change, no GitHub App permission change.

## Goal

A user that an admin creates with `POST /users` must change the admin-chosen password before they can do anything else. Until they do, their sessions can use only `GET /auth/me` and `POST /auth/password`. `POST /auth/logout` and `POST /auth/refresh` keep working (they are `@Public` and never consult the flag). Every other authenticated route answers 403 with a machine-readable code the Phase 4 web client can redirect on. A successful self password change clears the flag in the same compare-and-swap transaction that replaces the hash, revokes all sessions, issues new cookies and writes the audit row. The restriction is deny by default: a new route is blocked for restricted sessions unless it is explicitly marked.

## Acceptance criteria

API e2e tests (real MySQL and Redis) cover:

1. **Migration.** `User.mustChangePassword` exists as `BOOLEAN NOT NULL DEFAULT false`. A row inserted without the column (what the currently deployed code does) reads `false`; existing rows read `false`.
2. **Flag set on create.** `POST /users` stores `true` and writes `user.created` `{ role, changeRequired: true }`. `create-admin` stores `false` and writes `{ role: "admin", changeRequired: false }`.
3. **Login.** A flagged user logs in with 200 and cookies; the `MeResponse` body has `mustChangePassword: true` (`false` for others). `GET /auth/me` returns the same flag.
4. **Enforcement.** With a flagged session, a sweep over every route the app registers (found by discovery, not a hand-written list):
   - `GET /auth/me` returns 200; `POST /auth/password` is reachable (400, 403 or 204 depending on the body).
   - Every other non-public route returns 403 with exactly `{ statusCode: 403, error: "Forbidden", message: "Password change required", code: "password_change_required" }`, validated by the shared schema, for every role including admin.
   - `POST /auth/refresh` and `POST /auth/logout` work while restricted.
   - Control: the same sweep with an unflagged admin never gets that code.
   - The sweep must find a minimum set of routes (`GET /users`, `GET /audit-logs`, `POST /users`, …), so an empty discovery can't pass.
5. **Clearing the flag.** Only a successful `POST /auth/password` clears it; a wrong current password (403), a 400, a 429 and a concurrent-change 409 leave it `true`. After success, the old cookies get 401 and the new cookies get 200 on `GET /users` for a flagged admin; `user.password_changed` metadata is `{ sessionsRevoked, changeRequired: true }` (`false` for a normal change). The new password must differ from the initial one (400; already enforced by `ChangePasswordRequestSchema`).
6. **Admin invariants.** A flagged admin can't list, create, change a role, disable, enable or read audit logs (403 `password_change_required`, nothing written). Role change, disable and enable never touch the flag; a re-enabled flagged user is still restricted.
7. **Proof the test works.** The sweep in criterion 4 fails when the guard check is removed (checked locally, stated in the PR).
8. **Log hygiene.** The canary covers a forced change: the canary initial password, the canary new password and the 403 body appear in no log, no response and no audit metadata.
9. **Route scan.** The set of routes marked as allowed while a change is pending is exactly `AuthController.me` and `AuthController.changePassword`; the marker on a `@Public` or `@Roles` route or at class level is a violation.

## Decisions

| #   | Decision                     | Choice                                                                                                                                                                                                                                                                                                                                   |
| --- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1a  | Column design                | **`mustChangePassword Boolean @default(false)`** (`TINYINT(1) NOT NULL DEFAULT 0`). No backfill needed; `user.created` in the audit log already records "since when".                                                                                                                                                                    |
| 1b  | Existing rows                | **`false`, no backfill.** Confirmed at approval: nothing is deployed.                                                                                                                                                                                                                                                                    |
| 1c  | `create-admin` CLI           | **Not forced (`false`)**, written explicitly and audited as `changeRequired: false`. The operator types their own password; anyone with database credentials is already effectively an admin.                                                                                                                                            |
| 1d  | Migration                    | Hand-edited: `ALTER TABLE \`User\` ADD COLUMN \`mustChangePassword\` BOOLEAN NOT NULL DEFAULT false, ALGORITHM=INSTANT;` (metadata-only on MySQL 8.4). **If MySQL refuses INSTANT, stop and ask**; never fall back silently.                                                                                                             |
| 1e  | Rollout and rollback         | Migrate first, then deploy the app. The old code ignores the column (explicit `select` everywhere; inserts get the default). App rollback needs no down migration. Never drop the column: it would un-restrict flagged users.                                                                                                            |
| 2a  | Where it's enforced          | **In `AccessGuard`, deny by default.** `SessionResolver` selects `mustChangePassword` into `RequestAuth`; the guard refuses any flagged session unless the handler carries `@AllowPendingPasswordChange()` (handler metadata only, never class). The check runs before the role check.                                                   |
| 2b  | Route scan                   | `findRouteRuleViolations` reports the marker at class level or on a route whose rule isn't `authenticated`. `route-rules.spec.ts` pins the allowlist `{AuthController.me, AuthController.changePassword}`.                                                                                                                               |
| 2c  | Blocked request              | **403** (401 would start the client's refresh loop), body `{ statusCode: 403, error: "Forbidden", message: "Password change required", code: "password_change_required" }`. Strict `PasswordChangeRequiredErrorSchema` and `PASSWORD_CHANGE_REQUIRED` in `packages/shared`. Denied requests aren't audited.                              |
| 2d  | Refresh and logout           | Keep working, no change (both `@Public`). A refreshed session is still restricted: the flag is read per request, not stored in the session.                                                                                                                                                                                              |
| 3   | MeResponse                   | Required `mustChangePassword: z.boolean()` on the strict `MeResponseSchema`, from login and `/auth/me`. Not added to `UserSummary` in this phase.                                                                                                                                                                                        |
| 4a  | Who sets it                  | `POST /users` always sets `true` (no request field). An admin "require password change" endpoint for existing users is **out of scope** (follow-up).                                                                                                                                                                                     |
| 4b  | Clearing                     | Only a successful self change, in the same `updateMany` as the CAS: `where { id, passwordHash: verifiedHash, disabledAt: null }`, `data { passwordHash, mustChangePassword: false }`. The flag isn't in the `where`: in this phase an existing row's flag only goes true → false, through this same update, which also changes the hash. |
| 4c  | Audit                        | No new action. `user.created` `{ role, changeRequired }`; `user.password_changed` `{ sessionsRevoked, changeRequired }`. The key must not match `SENSITIVE_KEY` (`pass`, `hash`, …), so it is `changeRequired`; a unit test pins that it isn't redacted.                                                                                 |
| 5   | Login behaviour              | **200, cookies, `MeResponse` with the flag**, read in the existing `FOR UPDATE` re-check.                                                                                                                                                                                                                                                |
| 6a  | Last-active-admin rule       | **A flagged admin still counts** as an active admin in `lockActiveAdmins`; the lock query and its scope test are unchanged.                                                                                                                                                                                                              |
| 6b  | Can a flagged admin act?     | **No**: the guard refuses every admin route. In-transaction actor re-checks stay unchanged (no existing row can _become_ flagged in this phase).                                                                                                                                                                                         |
| 6c  | Disable, enable, role change | Don't touch the flag. Disable still revokes sessions; a re-enabled user is still restricted.                                                                                                                                                                                                                                             |

## Design

### Shared (`packages/shared/src/auth.ts`, exported from `index.ts`)

- `MeResponseSchema` gains `mustChangePassword: z.boolean()`, still `.strict()`.
- `PASSWORD_CHANGE_REQUIRED = "password_change_required" as const`.
- `PasswordChangeRequiredErrorSchema`: strict `{ statusCode: 403, error: "Forbidden", message: string, code: "password_change_required" }`.

### API

- `src/common/http.ts`: `RequestAuth.mustChangePassword: boolean`.
- `src/access/session-resolver.service.ts`: select and pass through `mustChangePassword`.
- `src/access/access.decorators.ts`: `ALLOW_PENDING_PASSWORD_CHANGE` metadata key and `AllowPendingPasswordChange()` (for `@Authenticated` handlers only).
- `src/access/access.guard.ts`: after `resolve`, before the role check, refuse a flagged session on an unmarked handler with the shared 403 body; `request.auth` isn't set when refused.
- `src/access/route-rules.ts`: extract `listRoutes(...)` returning `{ route, method, path, rule, allowsPendingPasswordChange }`; `findRouteRuleViolations` uses it and adds the two marker violations; the e2e sweep uses it too.
- `src/auth/auth.controller.ts`: the marker on `me` and `changePassword`; `me` returns the flag.
- `src/auth/auth.service.ts`: login's `FOR UPDATE` re-check also selects `mustChangePassword` (MySQL returns 0/1: map with `Boolean(...)`) and returns it with the user; `changePassword` reads the flag with the hash, clears it in the CAS `data`, and audits `changeRequired`.
- `src/users/users.service.ts`: `create` writes `mustChangePassword: true`, metadata `{ role, changeRequired: true }`.
- `src/users/create-admin.ts`: writes `false` explicitly, metadata `{ role: "admin", changeRequired: false }`.

### Migration

`apps/api/prisma/migrations/<timestamp>_user_must_change_password/migration.sql`: header comment (backward compatible, online, rollout and rollback), then the single `ALTER … ALGORITHM=INSTANT`. No grant changes (no new table).

## Steps (one commit each, with tests)

1. `feat(api): add User.mustChangePassword column (instant, default false)`. Schema, `pnpm --filter api exec prisma migrate dev --create-only --name user_must_change_password`, hand-edit, apply locally with `pnpm --filter api prisma migrate dev` (local test database only; never `migrate deploy`). e2e: column type, `NOT NULL`, default `0`; a row inserted without the column reads `false`.
2. `feat: expose mustChangePassword in MeResponse and RequestAuth`. Shared schema and error contract, resolver, login and `me`; `userWithPassword` and `signedInUser` get a `mustChangePassword` option. Unit and e2e updates.
3. `feat(api): successful password change clears mustChangePassword`. CAS and audit; unit test that `changeRequired` isn't redacted; e2e for success and every failure path.
4. `feat(api): admin-created users must change their password`. `POST /users` sets it; `create-admin` doesn't. e2e.
5. `feat(api): restrict sessions with a pending password change (deny by default)`. Decorator, guard check, `listRoutes`, marker violations, markers on `me` and `changePassword`. Unit tests for the guard and route rules; new e2e `password-change-required.e2e-spec.ts` (discovery sweep for a flagged viewer and admin, control, minimum route set, refresh and logout, full journey, flagged admin writes nothing, enable keeps the flag). Remove the guard check once to confirm the sweep fails; **stop if it doesn't**.
6. `test(api): log-hygiene canary covers the forced password change`.
7. `docs: forced password change on first login`. README, deploy notes (migration order, INSTANT, metadata lock and `lock_wait_timeout`, don't drop the column, CLI admin not forced, initial-password hand-over), follow-ups.

## Risks

- **Schema change on `User`, a hot table.** INSTANT avoids a rebuild but still takes a brief exclusive metadata lock: run it while traffic is quiet.
- **Deploy order.** New code before the migration fails every authenticated request (the resolver selects a missing column). The migration must run first.
- **Security-sensitive areas:** the global guard, session resolution, password-change CAS and session rotation, audit redaction, tagged raw SQL in login.
- **Allowlist creep:** mitigated by the pinned allowlist test and the marker violations.
- **Future `@Authenticated` routes** are blocked for flagged users by default (intended).
- **Invariant 4b** ("an existing row's flag only goes true → false") underpins decisions 4b and 6b; anything that sets the flag on an existing user must revisit both.

## Out of scope

- An admin "require password change" endpoint for existing users, admin password reset, expiring initial passwords (follow-ups below).
- `mustChangePassword` in `UserSummary` and the users list.
- Invitation emails, MFA, auditing denied requests, rate limits on admin endpoints, sessions per user, the web UI (Phase 4), `deploy/`, `.env.example`, CI changes.

## Follow-ups this adds

- **(a) Admin "require password change" for an existing user** (`POST /users/:id/require-password-change`). When built: add the flag to the password-change CAS `where` (so a change verified before the admin acted can't clear it); revoke the target's sessions; add the flag to the actor re-checks in `admin-lock.ts` and `enable`, so a newly flagged admin can't act through a request that already passed the guard.
- **(b) Initial passwords expire if unused** (e.g. 72 hours), checked at login: a flagged user whose initial password is older than the limit can't log in until an admin issues a new one. Needs a timestamp column (schema change), e.g. when the flag was set.
- `mustChangePassword` in `UserSummary` for the Phase 4 users page.
- Phase 4 web: on 403 with `code === "password_change_required"`, route to the change-password screen; read the flag from login and `/auth/me`.

## Environment

No new variables, no `ci.yml` change.
