import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { INestApplication, LoggerService, Type } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { Role } from "@agent-console/shared";
import type Redis from "ioredis";
import { configureApp } from "../src/app";
import { AppModule } from "../src/app.module";
import { type AppConfig, loadEnv } from "../src/config/env";
import { ACCESS_COOKIE, generateToken, hashToken, REFRESH_COOKIE } from "../src/common/tokens";
import {
  DEFAULT_LOGIN_RATE_LIMIT,
  LOGIN_RATE_LIMIT_OPTIONS,
  type LoginRateLimitOptions,
} from "../src/auth/login-rate-limiter.service";
import { PasswordService } from "../src/auth/password.service";
import { type Fetch, GITHUB_FETCH } from "../src/github/github-app.client";
import { JOB_QUEUE_OPTIONS, type JobQueueOptions } from "../src/jobs/job-queue.service";
import { SWEEP_INTERVAL_MS } from "../src/jobs/job-sweeper.service";
import { DAILY_BUDGETS } from "../src/jobs/budgets";
import { DEFAULT_DAILY_BUDGETS, type DailyBudgets } from "../src/jobs/job-policy";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  DEFAULT_RUN_STREAM_OPTIONS,
  RUN_STREAM_OPTIONS,
  type RunStreamOptions,
} from "../src/runs/run-stream.service";
import { createRedisClient } from "../src/redis/redis.module";

export const TEST_ORIGIN = "http://localhost:3000";

export function testConfig(): AppConfig {
  return loadEnv(process.env);
}

export interface TestAppOptions {
  /** Overrides for the login rate limiter. Every app gets its own Redis key prefix, and a high
   * per-IP limit unless a test sets one (all test requests come from the same address). */
  rateLimit?: Partial<LoginRateLimitOptions>;
  /** Replaces Nest's logger (the log-hygiene test captures everything logged). */
  logger?: LoggerService;
  /** Answers the API's calls to GitHub. Without it every call fails: tests never use the network. */
  githubFetch?: Fetch;
  /** Overrides for the event streams: tests don't wait for the real intervals. */
  runStream?: Partial<RunStreamOptions>;
  /** The daily budgets. The object is used as given, so a test can change it while it runs. */
  budgets?: DailyBudgets;
  /** Overrides for the configuration read from the environment. */
  config?: Partial<AppConfig>;
}

const noNetwork: Fetch = () => Promise.reject(new Error("e2e tests don't call GitHub"));

/** The real app (same HTTP settings as main.ts), plus optional test-only modules. */
export async function createTestApp(
  extraImports: Type[] = [],
  options: TestAppOptions = {},
): Promise<INestApplication> {
  const config = { ...testConfig(), ...options.config };
  const rateLimit: LoginRateLimitOptions = {
    ...DEFAULT_LOGIN_RATE_LIMIT,
    ipLimit: 10_000,
    prefix: uniqueRateLimitPrefix(),
    ...options.rateLimit,
  };
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.forRoot(config, extraImports)],
  })
    .overrideProvider(LOGIN_RATE_LIMIT_OPTIONS)
    .useValue(rateLimit)
    .overrideProvider(GITHUB_FETCH)
    .useValue(options.githubFetch ?? noNetwork)
    .overrideProvider(RUN_STREAM_OPTIONS)
    .useValue({ ...DEFAULT_RUN_STREAM_OPTIONS, ...options.runStream })
    .overrideProvider(SWEEP_INTERVAL_MS)
    .useValue(null)
    // Every spec shares one database, where each queued or running job counts $5 towards the
    // total: the real total would refuse reviews across specs. Budget tests pass their own.
    .overrideProvider(DAILY_BUDGETS)
    .useValue(options.budgets ?? { ...DEFAULT_DAILY_BUDGETS, totalUsd: 1_000_000 })
    .overrideProvider(JOB_QUEUE_OPTIONS)
    .useValue({ name: `test-${randomUUID()}` } satisfies JobQueueOptions)
    .compile();
  const app = moduleRef.createNestApplication({
    bodyParser: false,
    ...(options.logger ? { logger: options.logger } : {}),
  });
  configureApp(app, config);
  await app.init();
  return app;
}

/** The rate-limit key prefix the app was built with (for cleanup). */
export function rateLimitPrefixOf(app: INestApplication): string {
  return app.get<LoginRateLimitOptions>(LOGIN_RATE_LIMIT_OPTIONS).prefix;
}

/** A JSON request with the allowed Origin, as the web app sends it (CsrfGuard requires both). */
export function postJson(app: INestApplication, path: string, body: object = {}, cookie?: string) {
  const req = request(app.getHttpServer())
    .post(path)
    .set("Origin", TEST_ORIGIN)
    .set("Content-Type", "application/json");
  if (cookie) req.set("Cookie", cookie);
  return req.send(JSON.stringify(body));
}

/** A JSON request with any method (PATCH, PUT, DELETE, POST), the allowed Origin and an optional cookie. */
export function sendJson(
  app: INestApplication,
  method: "post" | "patch" | "put" | "delete",
  path: string,
  body: object = {},
  cookie?: string,
) {
  const agent = request(app.getHttpServer());
  const req = agent[method](path)
    .set("Origin", TEST_ORIGIN)
    .set("Content-Type", "application/json");
  if (cookie) req.set("Cookie", cookie);
  return req.send(JSON.stringify(body));
}

export interface SetCookie {
  name: string;
  value: string;
  /** Lowercased attribute names, with their values ("" for flags). */
  attributes: Record<string, string>;
}

/** Parses Set-Cookie headers. (Supertest won't send Secure cookies over http, so tests pass
 * Cookie headers themselves.) */
export function parseSetCookies(res: { headers: Record<string, unknown> }): Map<string, SetCookie> {
  const raw = res.headers["set-cookie"];
  const lines = Array.isArray(raw) ? (raw as string[]) : typeof raw === "string" ? [raw] : [];
  const cookies = new Map<string, SetCookie>();
  for (const line of lines) {
    const [pair = "", ...attrs] = line.split(";").map((p) => p.trim());
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq);
    const attributes: Record<string, string> = {};
    for (const attr of attrs) {
      const i = attr.indexOf("=");
      if (i === -1) attributes[attr.toLowerCase()] = "";
      else attributes[attr.slice(0, i).toLowerCase()] = attr.slice(i + 1);
    }
    cookies.set(name, { name, value: decodeURIComponent(pair.slice(eq + 1)), attributes });
  }
  return cookies;
}

/** The Cookie header for a login or refresh response's session cookies. */
export function sessionCookieHeader(res: { headers: Record<string, unknown> }): string {
  const cookies = parseSetCookies(res);
  const at = cookies.get(ACCESS_COOKIE)?.value;
  const rt = cookies.get(REFRESH_COOKIE)?.value;
  if (!at || !rt) throw new Error("response didn't set both session cookies");
  return `${ACCESS_COOKIE}=${at}; ${REFRESH_COOKIE}=${rt}`;
}

/** A user with a real argon2id password hash (as create-admin or login would make it). */
export async function userWithPassword(
  prisma: PrismaService,
  options: {
    role?: Role;
    password?: string;
    email?: string;
    disabled?: boolean;
    mustChangePassword?: boolean;
  } = {},
): Promise<{ id: string; email: string; password: string }> {
  const password = options.password ?? `pw-${randomUUID()}`;
  const email = options.email ?? uniqueEmail();
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await new PasswordService().hash(password),
      role: options.role ?? "viewer",
      disabledAt: options.disabled ? new Date() : null,
      mustChangePassword: options.mustChangePassword ?? false,
    },
    select: { id: true },
  });
  return { id: user.id, email, password };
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
  options: {
    disabled?: boolean;
    accessExpired?: boolean;
    revoked?: boolean;
    mustChangePassword?: boolean;
  } = {},
): Promise<{ userId: string; cookie: string }> {
  const now = Date.now();
  const token = generateToken();
  const user = await prisma.user.create({
    data: {
      email: uniqueEmail(),
      passwordHash: "not-a-real-hash",
      role,
      disabledAt: options.disabled ? new Date(now) : null,
      mustChangePassword: options.mustChangePassword ?? false,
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

/** Calls an /internal route as the worker does: a bearer token, no Origin and no cookies. */
export function asWorker(
  app: INestApplication,
  path: string,
  body: object = {},
  token = testConfig().WORKER_API_TOKEN,
) {
  return request(app.getHttpServer()).post(path).set("Authorization", `Bearer ${token}`).send(body);
}

/** The app's own job queue in Redis. Delete `bull:<name>:` keys with clearRedisPrefix. */
export function jobQueueNameOf(app: INestApplication): string {
  return app.get<JobQueueOptions>(JOB_QUEUE_OPTIONS).name;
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

/**
 * Disables every active admin except `keepIds`, so a test can control "how many active admins
 * exist" for the last-admin rule. It mutates shared data, so it is only safe when the e2e suite
 * runs with --runInBand (as `pnpm test:e2e` does) against a database whose name ends in `_test`;
 * it refuses to run otherwise.
 */
export async function isolateActiveAdmins(
  prisma: PrismaService,
  keepIds: readonly string[],
): Promise<void> {
  const rows = await prisma.$queryRaw<{ name: string }[]>`SELECT DATABASE() AS name`;
  const name = rows[0]?.name ?? "";
  if (!name.endsWith("_test")) {
    throw new Error("isolateActiveAdmins only runs against a database whose name ends in _test");
  }
  await prisma.user.updateMany({
    where: { role: "admin", disabledAt: null, id: { notIn: [...keepIds] } },
    data: { disabledAt: new Date() },
  });
}
