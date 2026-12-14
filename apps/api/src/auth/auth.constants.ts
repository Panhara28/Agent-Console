/** Access tokens are short-lived; the session row is re-checked on every request anyway. */
export const ACCESS_TTL_MS = 15 * 60_000;
/** A refresh token is valid for this long, but never beyond its session's expiresAt. */
export const REFRESH_TTL_MS = 7 * 24 * 3600_000;
/** Absolute session limit from login. Refreshing never extends it. */
export const SESSION_TTL_MS = 7 * 24 * 3600_000;
