import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication, Type } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { Role } from "@agent-console/shared";
import type Redis from "ioredis";
import { configureApp } from "../src/app";
import { AppModule } from "../src/app.module";
import { type AppConfig, loadEnv } from "../src/config/env";
import { ACCESS_COOKIE, generateToken, hashToken } from "../src/common/tokens";
import { PrismaService } from "../src/prisma/prisma.service";
import { createRedisClient } from "../src/redis/redis.module";

export const TEST_ORIGIN = "http://localhost:3000";

export function testConfig(): AppConfig {
  return loadEnv(process.env);
}

/** The real app (same HTTP settings as main.ts), plus optional test-only modules. */
export async function createTestApp(extraImports: Type[] = []): Promise<INestApplication> {
  const config = testConfig();
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.forRoot(config, extraImports)],
  }).compile();
  const app = moduleRef.createNestApplication({ bodyParser: false });
  configureApp(app, config);
  await app.init();
  return app;
}

export function uniqueEmail(): string {
  return `${randomUUID()}@example.test`;
}

/**
 * Creates a user with a live session directly in the database and returns the Cookie header for
 * it. (Supertest doesn't send Secure cookies over http, so tests pass the header explicitly.)
 */
export async function signedInUser(
  prisma: PrismaService,
  role: Role,
  options: { disabled?: boolean; accessExpired?: boolean; revoked?: boolean } = {},
): Promise<{ userId: string; cookie: string }> {
  const now = Date.now();
  const token = generateToken();
  const user = await prisma.user.create({
    data: {
      email: uniqueEmail(),
      passwordHash: "not-a-real-hash",
      role,
      disabledAt: options.disabled ? new Date(now) : null,
      sessions: {
        create: {
          accessTokenHash: hashToken(token),
          accessExpiresAt: new Date(options.accessExpired ? now - 1000 : now + 15 * 60_000),
          expiresAt: new Date(now + 7 * 24 * 3600_000),
          revokedAt: options.revoked ? new Date(now) : null,
        },
      },
    },
  });
  return { userId: user.id, cookie: `${ACCESS_COOKIE}=${token}` };
}

/** A Redis client for tests, on the same REDIS_URL as the app. */
export function testRedis(): Redis {
  return createRedisClient(testConfig().REDIS_URL);
}

/** A unique rate-limit key prefix, so test files and runs never share counters. */
export function uniqueRateLimitPrefix(): string {
  return `test:rl:${randomUUID()}:`;
}

/** Deletes every key under a test prefix. */
export async function clearRedisPrefix(redis: Redis, prefix: string): Promise<void> {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 100);
    if (keys.length > 0) await redis.del(...keys);
    cursor = next;
  } while (cursor !== "0");
}
