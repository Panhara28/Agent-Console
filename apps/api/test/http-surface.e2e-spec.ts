import type { INestApplication } from "@nestjs/common";
import { RequestMethod } from "@nestjs/common";
import { DiscoveryService, MetadataScanner, Reflector } from "@nestjs/core";
import { ModulesContainer } from "@nestjs/core/injector/modules-container";
import { listRoutes } from "../src/access/route-rules";
import { createTestApp } from "./helpers";

/**
 * Every request handler must be a Nest controller route. The access guard, the route scan and the
 * pending-password-change sweep (password-change-required.e2e-spec.ts) only see controller
 * routes, so a handler registered on Express directly (app.get(...), app.use(...)) would bypass
 * all of them without any test noticing. This reads Express's own router after the app is set up
 * and fails on anything that isn't a discovered controller route or a known middleware.
 */

interface Layer {
  name: string;
  route?: { path: string; methods: Record<string, boolean> };
  handle: { length: number };
}

/**
 * The non-route layers, in order: Nest's request-hook wrapper, our middleware from configureApp
 * (src/app.ts), and Nest's 404 and error handlers. A new app.use(...) shows up as an extra entry.
 * If configureApp or a Nest upgrade changes this list, update it deliberately: each entry here
 * must be middleware that never answers a request on its own route.
 */
const EXPECTED_MIDDLEWARE = [
  "<anonymous>/3", // Nest: onRequest/onResponse hooks
  "rawParser/3", // the GitHub webhook body only (src/github/webhook.constants.ts)
  // The change set route has its own, larger limit; the general one follows.
  "jsonParser/3",
  "jsonParser/3",
  "bodyParserErrorHandler/4",
  "cookieParser/3",
  "corsMiddleware/3",
  "<anonymous>/3", // Nest: 404 handler
  "<anonymous>/4", // Nest: error handler
];

function expressStack(app: INestApplication): Layer[] {
  const instance = app.getHttpAdapter().getInstance() as {
    router?: { stack: Layer[] };
  };
  if (!instance.router) throw new Error("not an Express 5 app: update this test");
  return instance.router.stack;
}

/** Problems with the app's HTTP surface; empty when every handler is a controller route. */
function unlistedHandlers(app: INestApplication): string[] {
  const controllerRoutes = new Set(
    listRoutes(
      new DiscoveryService(app.get(ModulesContainer)),
      new MetadataScanner(),
      new Reflector(),
    ).map((r) => `${RequestMethod[r.method].toLowerCase()} ${r.path}`),
  );
  const problems: string[] = [];
  const middleware: string[] = [];
  const expressRoutes = new Set<string>();
  for (const layer of expressStack(app)) {
    if (!layer.route) {
      middleware.push(`${layer.name}/${layer.handle.length}`);
      continue;
    }
    for (const method of Object.keys(layer.route.methods)) {
      const key = `${method} ${layer.route.path}`;
      expressRoutes.add(key);
      if (!controllerRoutes.has(key)) problems.push(`route outside Nest controllers: ${key}`);
    }
  }
  if (JSON.stringify(middleware) !== JSON.stringify(EXPECTED_MIDDLEWARE)) {
    problems.push(`unexpected middleware: ${JSON.stringify(middleware)}`);
  }
  for (const key of controllerRoutes) {
    if (!expressRoutes.has(key)) problems.push(`controller route missing from Express: ${key}`);
  }
  return problems;
}

describe("HTTP surface (e2e)", () => {
  it("has no handler outside Nest controllers", async () => {
    const app = await createTestApp();
    try {
      expect(unlistedHandlers(app)).toEqual([]);
      // Sanity: the comparison isn't vacuous.
      expect(expressStack(app).filter((layer) => layer.route).length).toBeGreaterThanOrEqual(10);
    } finally {
      await app.close();
    }
  });

  it("control: reports a raw Express route and a raw middleware", async () => {
    const app = await createTestApp();
    try {
      const adapter = app.getHttpAdapter();
      adapter.get("/raw-probe", (_req: unknown, res: { end: () => void }) => res.end());
      app.use((_req: unknown, _res: unknown, next: () => void) => next());
      const problems = unlistedHandlers(app);
      expect(problems).toContain("route outside Nest controllers: get /raw-probe");
      expect(problems.some((p) => p.startsWith("unexpected middleware:"))).toBe(true);
    } finally {
      await app.close();
    }
  });
});
