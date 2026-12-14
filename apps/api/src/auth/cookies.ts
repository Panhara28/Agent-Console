import type { HttpCookieOptions, HttpResponse } from "../common/http";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "../common/tokens";

/**
 * Both session cookies use the __Host- prefix, which browsers only accept with Secure, Path=/
 * and no Domain, so another subdomain can't set or overwrite them. SameSite=Strict keeps them
 * off cross-site requests; HttpOnly keeps them away from page scripts.
 */
function cookieOptions(maxAgeMs: number): HttpCookieOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/",
    maxAge: Math.max(0, Math.floor(maxAgeMs)),
  };
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  /** Time left on the access token and the refresh token when issued. */
  accessMaxAgeMs: number;
  refreshMaxAgeMs: number;
}

export function setSessionCookies(res: HttpResponse, tokens: IssuedTokens): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, cookieOptions(tokens.accessMaxAgeMs));
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, cookieOptions(tokens.refreshMaxAgeMs));
}

/** Deletes both cookies. Uses the same attributes, or browsers ignore it for __Host- cookies. */
export function clearSessionCookies(res: HttpResponse): void {
  res.cookie(ACCESS_COOKIE, "", cookieOptions(0));
  res.cookie(REFRESH_COOKIE, "", cookieOptions(0));
}
