import { RequestMethod } from "@nestjs/common";
import {
  GUARDS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from "@nestjs/common/constants";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { WebhookSignatureGuard } from "../github/webhook-signature.guard";
import {
  ACCESS_RULE,
  ALLOW_PENDING_PASSWORD_CHANGE,
  type AccessRule,
  AUDITED_ACTION,
  SKIP_CSRF,
} from "./access.decorators";

/** Everything except these can change state (including @All() and less common verbs). */
const SAFE = new Set([RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS]);

/** Request inputs that must be validated by a ZodValidationPipe. */
const VALIDATED_INPUTS = new Map<number, string>([
  [RouteParamtypes.BODY, "@Body"],
  [RouteParamtypes.QUERY, "@Query"],
  [RouteParamtypes.PARAM, "@Param"],
  [RouteParamtypes.RAW_BODY, "@RawBody"],
  // @Headers() can't take a pipe, so every use is reported: read a header through a decorator that
  // validates it, such as @RequiredIdempotencyKey().
  [RouteParamtypes.HEADERS, "@Headers"],
]);

interface RouteArgMetadata {
  index: number;
  pipes?: unknown[];
}

function unvalidatedInputs(controller: object, method: string): string[] {
  const args = (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, method) ?? {}) as Record<
    string,
    RouteArgMetadata
  >;
  const problems: string[] = [];
  for (const [key, arg] of Object.entries(args)) {
    const type = Number(key.split(":")[0]);
    const label = VALIDATED_INPUTS.get(type);
    if (!label) continue;
    if (!(arg.pipes ?? []).some((pipe) => pipe instanceof ZodValidationPipe)) {
      problems.push(`${label} argument ${arg.index} without ZodValidationPipe`);
    }
  }
  return problems;
}

export interface RouteInfo {
  /** "ControllerName.handlerName". */
  route: string;
  method: RequestMethod;
  /** Controller path plus handler path, with a leading slash; params stay as ":id". */
  path: string;
  /** The effective rule (handler first, then class), or undefined when there is none. */
  rule: AccessRule | undefined;
  /** The controller or handler has several paths, of which `path` holds only the first. */
  hasSeveralPaths: boolean;
  /** @AllowPendingPasswordChange() on the handler. */
  allowsPendingPasswordChange: boolean;
  /** The same marker on the controller class, which is never allowed. */
  classAllowsPendingPasswordChange: boolean;
  /** @SkipCsrf() on the handler. */
  skipsCsrf: boolean;
  /** The same marker on the controller class, which is never allowed. */
  classSkipsCsrf: boolean;
  /** @UseGuards(WebhookSignatureGuard) on the handler itself. */
  verifiesWebhookSignature: boolean;
  controller: object;
  /** The action named by @Audited, if any. */
  auditedAction: unknown;
  handlerName: string;
  classRule: AccessRule | undefined;
}

function joinPath(...parts: unknown[]): string {
  const segments = parts
    .map((part) => (Array.isArray(part) ? part[0] : part))
    .filter((part): part is string => typeof part === "string")
    .flatMap((part) => part.split("/"))
    .filter((segment) => segment !== "");
  return `/${segments.join("/")}`;
}

/** Every route handler of every controller the app registers, found by discovery. */
export function listRoutes(
  discovery: DiscoveryService,
  scanner: MetadataScanner,
  reflector: Reflector,
): RouteInfo[] {
  const routes: RouteInfo[] = [];
  for (const wrapper of discovery.getControllers()) {
    const { instance, metatype } = wrapper;
    if (!instance || !metatype) continue;
    const classRule = reflector.get<AccessRule | undefined>(ACCESS_RULE, metatype);
    // Both markers: any truthy value counts, exactly as the guards read them, so the scan can't
    // miss one they honour.
    const classMarker = Boolean(reflector.get<unknown>(ALLOW_PENDING_PASSWORD_CHANGE, metatype));
    const classSkipsCsrf = Boolean(reflector.get<unknown>(SKIP_CSRF, metatype));
    const prototype = Object.getPrototypeOf(instance) as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name];
      if (typeof handler !== "function") continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      const handlerPath = Reflect.getMetadata(PATH_METADATA, handler) as unknown;
      if (method === undefined || handlerPath === undefined) continue;
      routes.push({
        route: `${metatype.name}.${name}`,
        method,
        path: joinPath(Reflect.getMetadata(PATH_METADATA, metatype), handlerPath),
        hasSeveralPaths: [Reflect.getMetadata(PATH_METADATA, metatype), handlerPath].some(
          Array.isArray,
        ),
        rule: reflector.getAllAndOverride<AccessRule | undefined>(ACCESS_RULE, [handler, metatype]),
        allowsPendingPasswordChange: Boolean(
          reflector.get<unknown>(ALLOW_PENDING_PASSWORD_CHANGE, handler),
        ),
        classAllowsPendingPasswordChange: classMarker,
        skipsCsrf: Boolean(reflector.get<unknown>(SKIP_CSRF, handler)),
        classSkipsCsrf,
        verifiesWebhookSignature: (
          (Reflect.getMetadata(GUARDS_METADATA, handler) ?? []) as unknown[]
        ).includes(WebhookSignatureGuard),
        controller: metatype,
        auditedAction: reflector.get<unknown>(AUDITED_ACTION, handler),
        handlerName: name,
        classRule,
      });
    }
  }
  return routes;
}

/**
 * Lists routes that break the access conventions:
 * - no access rule (refused at runtime anyway, but almost certainly a mistake)
 * - a state-changing method without @Audited(action)
 * - a class-level @Public() on a controller with state-changing routes (makes every future
 *   handler public; put @Public() on individual handlers instead)
 * - a body, query or route parameter that isn't validated by a ZodValidationPipe, or any use of
 *   @Headers(), which can't be
 * - @AllowPendingPasswordChange() on a controller class, or on a route that isn't plain
 *   @Authenticated() (the guard only consults it for handlers, and a @Public() or @Roles()
 *   route has no business opting in)
 * - @SkipCsrf() on a controller class, or on a handler that doesn't itself verify a webhook
 *   signature (@UseGuards(WebhookSignatureGuard)) or admit only the worker (@WorkerOnly()):
 *   nothing a browser session can use may opt out of the CSRF check
 * - @WorkerOnly() outside /internal/, or another rule inside it (the reverse proxy blocks that
 *   path), or on a controller class
 */
export function findRouteRuleViolations(
  discovery: DiscoveryService,
  scanner: MetadataScanner,
  reflector: Reflector,
): string[] {
  const violations: string[] = [];
  for (const info of listRoutes(discovery, scanner, reflector)) {
    const { route, method, rule, classRule } = info;
    if (!rule) violations.push(`${route}: no access rule`);
    if (!SAFE.has(method)) {
      if (!info.auditedAction) {
        violations.push(`${route}: state-changing route without @Audited`);
      }
      if (classRule?.kind === "public") {
        violations.push(`${route}: state-changing route under a class-level @Public()`);
      }
    }
    for (const problem of unvalidatedInputs(info.controller, info.handlerName)) {
      violations.push(`${route}: ${problem}`);
    }
    if (info.classSkipsCsrf) {
      violations.push(`${route}: @SkipCsrf() at class level`);
    }
    if (info.skipsCsrf && !info.verifiesWebhookSignature && rule?.kind !== "worker") {
      violations.push(
        `${route}: @SkipCsrf() without WebhookSignatureGuard or @WorkerOnly() on the handler`,
      );
    }
    if (info.hasSeveralPaths) {
      violations.push(`${route}: several paths on one route; this scan checks only one`);
    }
    if ((rule?.kind === "worker") !== info.path.startsWith("/internal/")) {
      violations.push(`${route}: @WorkerOnly() and the /internal/ path must go together`);
    }
    if (classRule?.kind === "worker") {
      violations.push(`${route}: @WorkerOnly() at class level`);
    }
    if (info.classAllowsPendingPasswordChange) {
      violations.push(`${route}: @AllowPendingPasswordChange() at class level`);
    }
    if (info.allowsPendingPasswordChange && rule?.kind !== "authenticated") {
      violations.push(
        `${route}: @AllowPendingPasswordChange() on a route that isn't @Authenticated()`,
      );
    }
  }
  return violations;
}
