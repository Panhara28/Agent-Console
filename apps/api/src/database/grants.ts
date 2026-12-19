import { Prisma } from "../generated/prisma/client";

/**
 * Tables the runtime (app) user may only read and append to: the audit log, and the record of who
 * approved or rejected a plan, which nothing may rewrite afterwards.
 */
export const APPEND_ONLY_TABLES: ReadonlySet<string> = new Set([
  Prisma.ModelName.AuditLog,
  Prisma.ModelName.Approval,
]);

const IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/;
const HOST = /^[A-Za-z0-9.%_:-]{1,255}$/;

function assertIdentifier(kind: string, value: string): void {
  if (!IDENTIFIER.test(value)) {
    throw new Error(`Invalid ${kind}: only letters, digits and _ are allowed`);
  }
}

export interface GrantTarget {
  database: string;
  user: string;
  host: string;
}

function account({ user, host }: GrantTarget): string {
  assertIdentifier("user", user);
  if (!HOST.test(host)) throw new Error("Invalid host");
  return `'${user}'@'${host}'`;
}

/**
 * SQL that limits the runtime database user (DATABASE_URL) to data access only:
 * SELECT/INSERT/UPDATE/DELETE on every table, except append-only tables (AuditLog), which get
 * SELECT/INSERT only. It first revokes everything, because a database-level grant (for example
 * the one MySQL's MYSQL_USER gets) would override the table-level restriction.
 * The user gets no DDL rights and no access to _prisma_migrations.
 * Re-run it after every migration that adds a table.
 */
export function appUserGrantStatements(target: GrantTarget): string[] {
  assertIdentifier("database", target.database);
  const who = account(target);
  // REVOKE ALL doesn't remove MySQL 8 roles granted to the account; SET DEFAULT ROLE NONE
  // stops them from being active at login. Check `SHOW GRANTS` for leftover roles too.
  const statements = [
    `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${who};`,
    `SET DEFAULT ROLE NONE TO ${who};`,
  ];
  for (const table of Object.values(Prisma.ModelName)) {
    const privileges = APPEND_ONLY_TABLES.has(table)
      ? "SELECT, INSERT"
      : "SELECT, INSERT, UPDATE, DELETE";
    statements.push(`GRANT ${privileges} ON \`${target.database}\`.\`${table}\` TO ${who};`);
  }
  return statements;
}

/** SQL for the migration user (MIGRATE_DATABASE_URL), which owns the schema (DDL). */
export function migrateUserGrantStatements(target: GrantTarget): string[] {
  assertIdentifier("database", target.database);
  return [`GRANT ALL PRIVILEGES ON \`${target.database}\`.* TO ${account(target)};`];
}
