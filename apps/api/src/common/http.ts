import type { Role } from "@agent-console/shared";

/** The authenticated principal the access guard attaches to the request. */
export interface RequestAuth {
  userId: string;
  email: string;
  role: Role;
  sessionId: string;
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
