import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { RouteParamtypes } from "@nestjs/common/enums/route-paramtypes.enum";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { ACCESS_RULE, type AccessRule, AUDITED_ACTION } from "./access.decorators";

/** Everything except these can change state (including @All() and less common verbs). */
const SAFE = new Set([RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS]);

/** Request inputs that must be validated by a ZodValidationPipe. */
const VALIDATED_INPUTS = new Map<number, string>([
  [RouteParamtypes.BODY, "@Body"],
  [RouteParamtypes.QUERY, "@Query"],
  [RouteParamtypes.PARAM, "@Param"],
  [RouteParamtypes.RAW_BODY, "@RawBody"],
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

/**
 * Lists routes that break the access conventions:
 * - no access rule (refused at runtime anyway, but almost certainly a mistake)
 * - a state-changing method without @Audited(action)
 * - a class-level @Public() on a controller with state-changing routes (makes every future
 *   handler public; put @Public() on individual handlers instead)
 * - a body, query or route parameter that isn't validated by a ZodValidationPipe
 */
export function findRouteRuleViolations(
  discovery: DiscoveryService,
  scanner: MetadataScanner,
  reflector: Reflector,
): string[] {
  const violations: string[] = [];
  for (const wrapper of discovery.getControllers()) {
    const { instance, metatype } = wrapper;
    if (!instance || !metatype) continue;
    const classRule = reflector.get<AccessRule | undefined>(ACCESS_RULE, metatype);
    const prototype = Object.getPrototypeOf(instance) as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name];
      if (typeof handler !== "function") continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined || Reflect.getMetadata(PATH_METADATA, handler) === undefined) {
        continue;
      }
      const route = `${metatype.name}.${name}`;
      if (!reflector.getAllAndOverride(ACCESS_RULE, [handler, metatype])) {
        violations.push(`${route}: no access rule`);
      }
      if (!SAFE.has(method)) {
        if (!reflector.get(AUDITED_ACTION, handler)) {
          violations.push(`${route}: state-changing route without @Audited`);
        }
        if (classRule?.kind === "public") {
          violations.push(`${route}: state-changing route under a class-level @Public()`);
        }
      }
      for (const problem of unvalidatedInputs(metatype, name)) {
        violations.push(`${route}: ${problem}`);
      }
    }
  }
  return violations;
}
