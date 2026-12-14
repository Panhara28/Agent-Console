import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { createApp } from "./app";
import { loadEnv } from "./config/env";

async function bootstrap(): Promise<void> {
  // Validate the environment before anything else; exits with a list of invalid keys.
  const config = loadEnv(process.env);
  const app = await createApp(config);
  await app.listen(config.API_PORT);
  Logger.log(`API listening on port ${config.API_PORT}`, "Bootstrap");
}

bootstrap().catch((err: unknown) => {
  Logger.error(err instanceof Error ? err.message : "Startup failed", "Bootstrap");
  process.exit(1);
});
