import { createHash, randomBytes } from "node:crypto";

/** Opaque bearer secret: 32 random bytes, base64url. Only its SHA-256 is ever stored. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Cookie names. The __Host- prefix requires Secure, Path=/ and no Domain, so a sibling
 * subdomain can't set or overwrite them. */
export const ACCESS_COOKIE = "__Host-ac_at";
export const REFRESH_COOKIE = "__Host-ac_rt";
