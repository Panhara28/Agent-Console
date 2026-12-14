import { defineConfig, env } from "prisma/config";

// Prisma 7 reads the database URL here instead of in schema.prisma.
// DATABASE_URL must be set in the environment; no .env file is loaded automatically.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: env("DATABASE_URL") },
});
