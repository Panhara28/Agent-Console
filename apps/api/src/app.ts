import type { INestApplication, Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import { bodyParserErrorHandler } from "./common/body-parser-errors";
import type { AppConfig } from "./config/env";

/** Largest accepted JSON body. Larger requests get 413 before any handler runs. */
export const JSON_BODY_LIMIT = "100kb";

/**
 * App-wide HTTP settings, shared by main.ts and the e2e tests so tests exercise the real setup.
 * The app must be created with { bodyParser: false }: only JSON bodies are parsed (no
 * urlencoded or multipart), with a size limit.
 */
export function configureApp(app: INestApplication, config: AppConfig): INestApplication {
  const express = app as NestExpressApplication;
  express.disable("x-powered-by");
  express.set("trust proxy", config.TRUST_PROXY);
  express.useBodyParser("json", { limit: JSON_BODY_LIMIT });
  // Must come straight after the body parser: hides parse error messages, which quote the body.
  express.use(bodyParserErrorHandler);
  express.use(cookieParser());
  app.enableCors({
    origin: config.WEB_ORIGIN,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    allowedHeaders: ["Content-Type"],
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
