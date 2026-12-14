import { PasswordService } from "../auth/password.service";
import { PrismaService } from "../prisma/prisma.service";
import { createAdmin, CreateAdminError, parseCreateAdminEnv } from "../users/create-admin";

// Creates the first admin account from DATABASE_URL, ADMIN_EMAIL and ADMIN_PASSWORD.
// Prints only the new user's id; never the email, password or connection details.
// Usage (see README): pnpm --filter api admin:create
async function main(): Promise<void> {
  const input = parseCreateAdminEnv(process.env);
  const prisma = new PrismaService(input.DATABASE_URL);
  try {
    const user = await createAdmin(prisma, new PasswordService(), {
      email: input.ADMIN_EMAIL,
      password: input.ADMIN_PASSWORD,
    });
    process.stdout.write(`Created admin user ${user.id}\n`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  // Database errors can include connection details, so only our own messages are printed.
  const message = err instanceof CreateAdminError ? err.message : "unexpected error (database?)";
  process.stderr.write(`create-admin failed: ${message}\n`);
  process.exit(1);
});
