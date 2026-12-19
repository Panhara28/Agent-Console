import type { INestApplication, Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { IDEMPOTENCY_KEY_HEADER } from "@agent-console/shared";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import { bodyParserErrorHandler } from "./common/body-parser-errors";
import type { AppConfig } from "./config/env";
import { CHANGE_SET_BODY_LIMIT, isChangeSetRequest } from "./jobs/change-set.constants";
import { isWebhookRequest, WEBHOOK_BODY_LIMIT } from "./github/webhook.constants";

/** Largest accepted JSON body. Larger requests get 413 before any handler runs. */
export const JSON_BODY_LIMIT = "100kb";

/**
 * App-wide HTTP settings, shared by main.ts and the e2e tests so tests exercise the real setup.
 * The app must be created with { bodyParser: false }: only JSON bodies are parsed (no
 * urlencoded or multipart), with a size limit. The one exception is the GitHub webhook, whose
 * body stays a raw Buffer until its signature is verified.
 */
export function configureApp(app: INestApplication, config: AppConfig): INestApplication {
  const express = app as NestExpressApplication;
  express.disable("x-powered-by");
  express.set("trust proxy", config.TRUST_PROXY);
  // Before the JSON parser, which then skips a body that was already read. No decompression: the
  // signature covers the bytes as sent, and a compressed body could expand past the limit.
  express.useBodyParser("raw", {
    type: isWebhookRequest,
    limit: WEBHOOK_BODY_LIMIT,
    inflate: false,
  });
  // Before the general parser, which then skips a body that was already read. The route needs the
  // worker's token, which is checked after the body is read: the size is bounded all the same.
  express.useBodyParser("json", { type: isChangeSetRequest, limit: CHANGE_SET_BODY_LIMIT });
  express.useBodyParser("json", { limit: JSON_BODY_LIMIT });
  // Must come straight after the body parsers: hides parse error messages, which quote the body.
  express.use(bodyParserErrorHandler);
  express.use(cookieParser());
  app.enableCors({
    origin: config.WEB_ORIGIN,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    // Last-Event-ID: for a client that resumes an event stream itself, with fetch.
    allowedHeaders: ["Content-Type", IDEMPOTENCY_KEY_HEADER, "Last-Event-ID"],
    // Without this the web app can't read it on a 409 or 503.
    exposedHeaders: ["Retry-After"],
    maxAge: 600,
  });
  app.enableShutdownHooks();
  return app;
}

export async function createApp(
  config: AppConfig,
  extraImports: Type[] = [],
): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule.forRoot(config, extraImports),
    {
      bodyParser: false,
    },
  );
  return configureApp(app, config);
}
