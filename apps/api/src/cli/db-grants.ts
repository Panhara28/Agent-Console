import { parseArgs } from "node:util";
import { appUserGrantStatements, migrateUserGrantStatements } from "../database/grants";

// Prints the GRANT statements for the two database users. It never connects to a database:
// a human reviews the output and runs it as a MySQL administrator.
// Usage: pnpm --filter api db:grants --database agent_console --app-user app --migrate-user migrator [--host %]
const { values } = parseArgs({
  options: {
    database: { type: "string" },
    "app-user": { type: "string" },
    "migrate-user": { type: "string" },
    host: { type: "string", default: "%" },
  },
  strict: true,
});

const database = values.database;
const appUser = values["app-user"];
const migrateUser = values["migrate-user"];
if (!database || !appUser || !migrateUser) {
  process.stderr.write("Required: --database, --app-user and --migrate-user (optional: --host)\n");
  process.exit(2);
}
if (appUser === migrateUser) {
  process.stderr.write("The app user and the migration user must be different accounts.\n");
  process.exit(2);
}

const host = values.host ?? "%";
const lines = [
  "-- Migration user: owns the schema and runs `prisma migrate deploy`.",
  ...migrateUserGrantStatements({ database, user: migrateUser, host }),
  "-- App user: data access only; AuditLog is append-only (SELECT, INSERT).",
  ...appUserGrantStatements({ database, user: appUser, host }),
];
process.stdout.write(`${lines.join("\n")}\n`);
