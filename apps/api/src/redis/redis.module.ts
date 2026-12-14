import { Global, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import Redis from "ioredis";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";
import { REDIS_CLIENT } from "./redis.constants";

/**
 * The client connects on its first command (lazyConnect), so building the app (for example in
 * the route-rules test) opens no connection. A failing command rejects quickly instead of being
 * queued: callers such as the login rate limiter fail closed.
 */
export function createRedisClient(url: string): Redis {
  return new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 5_000,
  });
}

/** Closes the connection on shutdown: QUIT when connected, otherwise just disconnect. */
export async function closeRedisClient(client: Redis): Promise<void> {
  if (client.status === "ready") {
    await client.quit();
  } else {
    client.disconnect();
  }
}

@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => createRedisClient(config.REDIS_URL),
    },
  ],
  exports: [REDIS_CLIENT],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(@Inject(REDIS_CLIENT) private readonly client: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await closeRedisClient(this.client);
  }
}
