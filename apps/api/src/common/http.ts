import { UnauthorizedException } from "@nestjs/common";
import type { Role } from "@agent-console/shared";

/** The authenticated principal the access guard attaches to the request. */
export interface RequestAuth {
  userId: string;
  email: string;
  role: Role;
  sessionId: string;
  /** Read from the database on every request; true until the initial password is replaced. */
  mustChangePassword: boolean;
}

/**
 * The parts of the Express request the guards and controllers use. Defined here so the api
 * doesn't need @types/express.
 */
export interface HttpRequest {
  method: string;
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Set by cookie-parser. */
  cookies?: Record<string, string | undefined>;
  /** Set by AccessGuard for authenticated routes. */
  auth?: RequestAuth;
}

export function headerValue(request: HttpRequest, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** Cookie options the api sets. Always the full __Host- set; see src/auth/cookies.ts. */
export interface HttpCookieOptions {
  httpOnly: true;
  secure: true;
  sameSite: "strict";
  path: "/";
  /** Milliseconds; Express writes Max-Age in seconds. 0 deletes the cookie. */
  maxAge: number;
}

/** The parts of the Express response the controllers use (with @Res({ passthrough: true })). */
export interface HttpResponse {
  cookie(name: string, value: string, options: HttpCookieOptions): unknown;
  setHeader(name: string, value: string): unknown;
  status(code: number): unknown;
}

/** Client details recorded with sessions and audit rows. */
export interface ClientInfo {
  ip?: string;
  userAgent?: string;
}

export function clientInfo(request: HttpRequest): ClientInfo {
  return { ip: request.ip, userAgent: headerValue(request, "user-agent")?.slice(0, 512) };
}

/** AccessGuard has set req.auth on every role-restricted route. */
export function requireAuth(req: HttpRequest): RequestAuth {
  if (!req.auth) throw new UnauthorizedException();
  return req.auth;
}
