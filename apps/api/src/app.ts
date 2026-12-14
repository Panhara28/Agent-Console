import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";

/** App-wide settings shared by main.ts and the e2e tests, so tests exercise the real setup. */
export function configureApp(app: INestApplication): INestApplication {
  (app as NestExpressApplication).disable("x-powered-by");
  app.enableShutdownHooks();
  return app;
}
