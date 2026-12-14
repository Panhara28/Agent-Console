import { RequestMethod } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { ACCESS_RULE, AUDITED_ACTION } from "./access.decorators";

const UNSAFE = new Set([
  RequestMethod.POST,
  RequestMethod.PUT,
  RequestMethod.PATCH,
  RequestMethod.DELETE,
]);

/**
 * Lists routes that break the access conventions: no access rule (refused at runtime anyway,
 * but almost certainly a mistake), or a state-changing method without @Audited(action).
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
    const prototype = Object.getPrototypeOf(instance) as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name];
      if (typeof handler !== "function") continue;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (method === undefined || Reflect.getMetadata(PATH_METADATA, handler) === undefined)
        continue;
      const route = `${metatype.name}.${name}`;
      if (!reflector.getAllAndOverride(ACCESS_RULE, [handler, metatype])) {
        violations.push(`${route}: no access rule`);
      }
      if (UNSAFE.has(method) && !reflector.get(AUDITED_ACTION, handler)) {
        violations.push(`${route}: state-changing route without @Audited`);
      }
    }
  }
  return violations;
}
