import { defineConfig } from "prisma/config";

// Prisma 7 reads the migration connection URL here instead of in schema.prisma.
// Migrations run as the migration user (owns DDL): MIGRATE_DATABASE_URL, falling back to
// DATABASE_URL for CI and local test databases where one user does both.
// `prisma generate` needs no database, so the URL is optional here; migrate commands fail
// with a clear error if neither variable is set.
// No .env file is loaded automatically.
const url = process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  ...(url ? { datasource: { url } } : {}),
});
