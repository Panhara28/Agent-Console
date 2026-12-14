import type { INestApplication, Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import { AppModule } from "./app.module";
import type { AppConfig } from "./config/env";

/**
 * App-wide HTTP settings, shared by main.ts and the e2e tests so tests exercise the real setup.
 * The app must be created with { bodyParser: false }; JSON parsing is configured here.
 */
export function configureApp(app: INestApplication, config: AppConfig): INestApplication {
  const express = app as NestExpressApplication;
  express.disable("x-powered-by");
  express.set("trust proxy", config.TRUST_PROXY);
  express.use(cookieParser());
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
