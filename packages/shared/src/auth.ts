import { z } from "zod";

export const ROLES = ["viewer", "operator", "approver", "admin"] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

// The API enforces these; the web app uses them to disable what a role can't do.
/** May start agent jobs. */
export const OPERATOR_ROLES = ["operator", "approver", "admin"] as const satisfies readonly Role[];
/** May approve, or accept a risk by ignoring a finding. */
export const APPROVER_ROLES = ["approver", "admin"] as const satisfies readonly Role[];

export const isOperatorRole = (role: Role) => (OPERATOR_ROLES as readonly Role[]).includes(role);
export const isApproverRole = (role: Role) => (APPROVER_ROLES as readonly Role[]).includes(role);

/**
 * The one email normalisation used everywhere an email identifies an account: storing it,
 * looking it up at login, and keying the login rate limiter. Using the same function for all
 * three means a variant spelling (case, surrounding spaces, fullwidth or other compatibility
 * forms) can't reach the same account through a different rate-limit bucket.
 * NFKC folds compatibility characters (e.g. fullwidth "ＡＤＭＩＮ＠ＥＸＡＭＰＬＥ．ＣＯＭ") to their
 * canonical form before lowercasing.
 */
export function normalizeEmail(email: string): string {
  return email.normalize("NFKC").trim().toLowerCase();
}

/** Upper bound on password input, so hashing cost can't be abused with huge bodies. */
export const PASSWORD_MAX_LENGTH = 128;

/** Policy for passwords being set: create-admin, admin-created users and password change. */
export const PASSWORD_MIN_LENGTH = 12;
export const NewPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

/** Body for state-changing endpoints that take no input (refresh, logout). The client still
 * sends `{}` as JSON, because the CSRF guard requires application/json. */
export const EmptyBodySchema = z.object({}).strict();

/**
 * Accepted email addresses, after normalizeEmail: ASCII only, written out here rather than
 * relying on a library default. `User.email` uses utf8mb4_unicode_ci, which treats accented and
 * unaccented letters as equal; restricting stored and looked-up emails to lowercase ASCII without
 * spaces makes that collation's equality the same as byte equality, so two different accepted
 * emails can never reach the same account (pinned by apps/api/test/email-collation.e2e-spec.ts).
 * Same pattern as zod 4.6's default email regex (with redundant escapes removed), so login accepts exactly what it did before.
 */
export const ASCII_EMAIL =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
export const EMAIL_MAX_LENGTH = 254;

/** An account email: normalised, then checked against ASCII_EMAIL. Messages never echo input. */
export const EmailSchema = z
  .string()
  .max(320, "must be an email address")
  .transform(normalizeEmail)
  .pipe(
    z
      .string()
      .max(EMAIL_MAX_LENGTH, "must be an email address")
      .regex(ASCII_EMAIL, "must be an email address"),
  );

export const LoginRequestSchema = z
  .object({
    email: EmailSchema,
    // No policy checks at login: they'd only tell an attacker which passwords can't exist.
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const MeResponseSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    role: RoleSchema,
    /** True until the user replaces the admin-chosen initial password. */
    mustChangePassword: z.boolean(),
  })
  .strict();
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** The `code` of the 403 a session with a pending password change gets on every other route. */
export const PASSWORD_CHANGE_REQUIRED = "password_change_required" as const;

/** Body of that 403, so clients (and tests) can recognise it without matching on the message. */
export const PasswordChangeRequiredErrorSchema = z
  .object({
    statusCode: z.literal(403),
    error: z.literal("Forbidden"),
    message: z.string(),
    code: z.literal(PASSWORD_CHANGE_REQUIRED),
  })
  .strict();
export type PasswordChangeRequiredError = z.infer<typeof PasswordChangeRequiredErrorSchema>;

/** Self password change. The current password gets no policy check (it may predate the policy). */
export const ChangePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    newPassword: NewPasswordSchema,
  })
  .strict()
  .refine((body) => body.newPassword !== body.currentPassword, {
    message: "must differ from the current password",
    path: ["newPassword"],
  });
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;
