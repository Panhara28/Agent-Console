import {
  EmailSchema,
  NewPasswordSchema,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "@agent-console/shared";
import { z } from "zod";
import { AuditService } from "../audit/audit.service";
import type { PasswordService } from "../auth/password.service";
import { Prisma } from "../generated/prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

/** A problem the operator can fix. The message never contains the email or password. */
export class CreateAdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreateAdminError";
  }
}

const CreateAdminEnvSchema = z.object({
  DATABASE_URL: z
    .string({ error: "is required" })
    .refine((v) => /^(mysql|mariadb):\/\//.test(v), "must be a mysql:// or mariadb:// URL"),
  // The shared EmailSchema (normalised, ASCII only), the same rule as login and POST /users.
  ADMIN_EMAIL: z.string({ error: "is required" }).pipe(EmailSchema),
  // Any problem is reported as the policy, without the zod message (which could quote the value).
  ADMIN_PASSWORD: NewPasswordSchema,
});

export type CreateAdminInput = z.infer<typeof CreateAdminEnvSchema>;

/** Reads the CLI's environment. Errors name the variable and the rule, never the value. */
export function parseCreateAdminEnv(env: NodeJS.ProcessEnv): CreateAdminInput {
  const result = CreateAdminEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const key = String(issue.path[0] ?? "(env)");
      return key === "ADMIN_PASSWORD"
        ? `ADMIN_PASSWORD: must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters`
        : `${key}: ${issue.message}`;
    });
    throw new CreateAdminError([...new Set(issues)].join("; "));
  }
  return result.data;
}

/**
 * Creates the first admin account. Refuses if any account already uses the email (including
 * spellings the database collation treats as equal). The user and its user.created audit row are
 * written in one transaction. There is no default password: it must come from ADMIN_PASSWORD.
 */
export async function createAdmin(
  prisma: PrismaService,
  passwords: PasswordService,
  input: { email: string; password: string },
): Promise<{ id: string }> {
  // Validated here as well as in parseCreateAdminEnv, so no caller can store an email the login
  // schema would refuse (or one the database collation could equate with another account's).
  const parsed = EmailSchema.safeParse(input.email);
  if (!parsed.success) throw new CreateAdminError("ADMIN_EMAIL: must be an email address");
  const email = parsed.data;
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) throw new CreateAdminError("A user with this email already exists");

  const passwordHash = await passwords.hash(input.password);
  const audit = new AuditService(prisma);
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        // The operator typed this password themselves, so it is not forced to change.
        data: { email, passwordHash, role: "admin", mustChangePassword: false },
        select: { id: true },
      });
      await audit.record(
        {
          actor: { type: "system", id: "cli:create-admin" },
          action: "user.created",
          target: { type: "user", id: user.id },
          metadata: { role: "admin", changeRequired: false },
        },
        tx,
      );
      return user;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new CreateAdminError("A user with this email already exists");
    }
    throw err;
  }
}
