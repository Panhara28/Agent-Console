import { z } from "zod";

export const ROLES = ["viewer", "operator", "approver", "admin"] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;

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

/** Policy for passwords being set (create-admin now, password change in Phase 1c). */
export const PASSWORD_MIN_LENGTH = 12;
export const NewPasswordSchema = z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH);

/** Body for state-changing endpoints that take no input (refresh, logout). The client still
 * sends `{}` as JSON, because the CSRF guard requires application/json. */
export const EmptyBodySchema = z.object({}).strict();

export const LoginRequestSchema = z
  .object({
    email: z.string().max(320).transform(normalizeEmail).pipe(z.email().max(254)),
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
  })
  .strict();
export type MeResponse = z.infer<typeof MeResponseSchema>;
