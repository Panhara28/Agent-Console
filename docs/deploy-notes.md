# Deploy notes

Human-run steps for the VPS. Agents don't deploy or touch servers; see `CLAUDE.md`.

## Database users (Phase 1)

The API uses two MySQL accounts, so the audit log is append-only even if the app is compromised.

| Account                          | Env var                | Used by                                                 | Rights                                                                                                                         |
| -------------------------------- | ---------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Migration user (e.g. `migrator`) | `MIGRATE_DATABASE_URL` | the one-off `migrate` service (`prisma migrate deploy`) | all privileges on the app database (owns the schema)                                                                           |
| App user (e.g. `app`)            | `DATABASE_URL`         | `api` at runtime                                        | SELECT, INSERT, UPDATE, DELETE on each table; **SELECT, INSERT only on `AuditLog`**; no DDL, no access to `_prisma_migrations` |

`prisma.config.ts` uses `MIGRATE_DATABASE_URL` for migrations and falls back to `DATABASE_URL` when it isn't set (CI and local test databases, where one root user does both). In production, set both, and give the `api` container only `DATABASE_URL`.

### Setting up the users

1. Create both accounts as a MySQL administrator, each with its own strong password. Don't reuse `MYSQL_ROOT_PASSWORD`.
2. Print the grants and review them:

   ```bash
   pnpm --filter api build
   pnpm --filter api db:grants --database agent_console --app-user app --migrate-user migrator
   ```

   The script only prints SQL; it never connects to a database. The app user's grants start with `REVOKE ALL PRIVILEGES`, because a database-wide grant (such as the one MySQL's `MYSQL_USER` gets automatically) would override the table-level restriction.

3. Run the printed SQL as the administrator.
4. **After every migration that adds a table, re-run the app user's grants.** Until you do, the API gets "command denied" on the new table, so the failure is loud rather than silent.

### Checking it

As the app user, this must fail with "command denied":

```sql
UPDATE AuditLog SET action = action LIMIT 1;
```

Also run `SHOW GRANTS FOR 'app'@'%';` and check that it lists no roles: `REVOKE ALL PRIVILEGES` doesn't remove MySQL 8 roles granted to the account. The generated SQL runs `SET DEFAULT ROLE NONE`, but revoke any leftover role explicitly.

The API e2e suite checks the same thing automatically (`apps/api/test/db-privileges.e2e-spec.ts`).

### TLS

The API allows fetching MySQL's RSA public key over a non-TLS connection only for loopback hosts and single-label hosts such as the Compose service name `mysql` on the private Docker network. For any other database host, add TLS (`?ssl=true` in the URL); otherwise the connection fails.

### Changes needed in deploy files (human-owned)

- `deploy/docker-compose.yml`: give the `migrate` service `MIGRATE_DATABASE_URL` and the `api` service only `DATABASE_URL` (the app user). Tracked in `docs/follow-ups.md` with the separate-env-files item.

## Proxy and client IP

Set `TRUST_PROXY` to the address or CIDR of the reverse proxy in front of the API, as the API sees it. With Docker port publishing that is usually the bridge gateway (for example `172.18.0.1`), not `loopback`. If this is wrong, rate limits and audit-log IPs see either one IP for everyone or a spoofable `X-Forwarded-For`. `true` is refused at startup.

## Web and API domains

The web app and API must share a parent domain (for example `console.example.com` and `api.example.com`), because the session cookies are `SameSite=Strict`. Set `WEB_ORIGIN=https://console.example.com` on the API; the API refuses non-https origins in production.
