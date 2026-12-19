import { SetMetadata } from "@nestjs/common";
import type { AuditAction, Role } from "@agent-console/shared";

export const ACCESS_RULE = "access:rule";
export const AUDITED_ACTION = "access:audited";
export const SKIP_CSRF = "access:skip-csrf";
export const ALLOW_PENDING_PASSWORD_CHANGE = "access:allow-pending-password-change";

export type AccessRule =
  | { kind: "public" }
  | { kind: "authenticated" }
  | { kind: "roles"; roles: readonly Role[] }
  | { kind: "worker" };

/** Anyone, signed in or not. Use sparingly (health checks, login). */
export const Public = () => SetMetadata(ACCESS_RULE, { kind: "public" } satisfies AccessRule);

/** Any signed-in user, whatever their role. */
export const Authenticated = () =>
  SetMetadata(ACCESS_RULE, { kind: "authenticated" } satisfies AccessRule);

/** Signed-in users with one of these roles. There is no implicit hierarchy: list every role. */
export const Roles = (...roles: [Role, ...Role[]]) =>
  SetMetadata(ACCESS_RULE, { kind: "roles", roles } satisfies AccessRule);

/**
 * Only the worker, with WORKER_API_TOKEN as a bearer token. Sessions are never looked at, so no
 * user can reach these routes, not even an admin. The route scan keeps them under /internal/.
 */
export const WorkerOnly = () => SetMetadata(ACCESS_RULE, { kind: "worker" } satisfies AccessRule);

/** Roles allowed on operator routes: approvers and admins can do everything operators can. */
export const OPERATOR_ROLES = ["operator", "approver", "admin"] as const satisfies readonly Role[];

/** Roles that may approve, or accept a risk by ignoring a finding. */
export const APPROVER_ROLES = ["approver", "admin"] as const satisfies readonly Role[];

export function isApproverRole(role: Role): boolean {
  return (APPROVER_ROLES as readonly Role[]).includes(role);
}

/** Whether a role may start reviews. */
export function isOperatorRole(role: Role): boolean {
  return (OPERATOR_ROLES as readonly Role[]).includes(role);
}

/** Marks a state-changing route and names the audit action it records. Checked by a route scan test. */
export const Audited = (action: AuditAction) => SetMetadata(AUDITED_ACTION, action);

/**
 * Exempts a route from the JSON + Origin check. Only for callers that aren't browsers: the route
 * scan fails unless the same handler carries @UseGuards(WebhookSignatureGuard) or @WorkerOnly(),
 * and refuses it on a class.
 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF, true);

/**
 * Lets a session with a pending password change (User.mustChangePassword) use this route.
 * Every other route refuses such a session with 403 password_change_required (see AccessGuard).
 * Handler level only, and only on @Authenticated() routes: the route scan reports it on a class,
 * on a @Public() or @Roles() route, and route-rules.spec.ts pins the exact set of routes that
 * carry it. Adding it is a security decision, not a convenience.
 */
export const AllowPendingPasswordChange = () => SetMetadata(ALLOW_PENDING_PASSWORD_CHANGE, true);
