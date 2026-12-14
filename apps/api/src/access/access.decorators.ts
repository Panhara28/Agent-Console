import { SetMetadata } from "@nestjs/common";
import type { AuditAction, Role } from "@agent-console/shared";

export const ACCESS_RULE = "access:rule";
export const AUDITED_ACTION = "access:audited";
export const SKIP_CSRF = "access:skip-csrf";

export type AccessRule =
  { kind: "public" } | { kind: "authenticated" } | { kind: "roles"; roles: readonly Role[] };

/** Anyone, signed in or not. Use sparingly (health checks, login). */
export const Public = () => SetMetadata(ACCESS_RULE, { kind: "public" } satisfies AccessRule);

/** Any signed-in user, whatever their role. */
export const Authenticated = () =>
  SetMetadata(ACCESS_RULE, { kind: "authenticated" } satisfies AccessRule);

/** Signed-in users with one of these roles. There is no implicit hierarchy: list every role. */
export const Roles = (...roles: [Role, ...Role[]]) =>
  SetMetadata(ACCESS_RULE, { kind: "roles", roles } satisfies AccessRule);

/** Roles allowed on operator routes: approvers and admins can do everything operators can. */
export const OPERATOR_ROLES = ["operator", "approver", "admin"] as const satisfies readonly Role[];

/** Marks a state-changing route and names the audit action it records. Checked by a route scan test. */
export const Audited = (action: AuditAction) => SetMetadata(AUDITED_ACTION, action);

/** Exempts a route from the JSON + Origin check. Only for non-browser callers that
 * authenticate another way (e.g. signed GitHub webhooks). */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF, true);
