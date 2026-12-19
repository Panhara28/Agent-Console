// The e2e stack: the real API on a test database, one admin, and the built web app.
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("../..", import.meta.url));
const root = fileURLToPath(new URL("../../../..", import.meta.url));
const apiDir = fileURLToPath(new URL("../../../api", import.meta.url));

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`web e2e tests need ${name} (see README: web e2e)`);
  return value;
}

// The tests write users into the database, so refuse anything that isn't a test database.
const databaseUrl = new URL(required("DATABASE_URL"));
const database = databaseUrl.pathname.slice(1);
if (!database.endsWith("_test") || !["localhost", "127.0.0.1"].includes(databaseUrl.hostname)) {
  throw new Error("Refusing to run web e2e tests: DATABASE_URL must be a local *_test database");
}
const redisUrl = required("REDIS_URL");
// The run clears the login limits, so never point it at a Redis that others rely on.
if (!["localhost", "127.0.0.1"].includes(new URL(redisUrl).hostname)) {
  throw new Error("Refusing to run web e2e tests against a Redis that isn't on this machine");
}
const apiUrl = new URL(required("E2E_API_URL"));
const webUrl = new URL(required("E2E_WEB_URL"));

const env = {
  ...process.env,
  NODE_ENV: "test",
  API_PORT: apiUrl.port,
  WEB_ORIGIN: webUrl.origin,
  NEXT_PUBLIC_API_URL: apiUrl.origin,
  // Agent jobs and the GitHub App are on, with throwaway values: fake-github.mjs answers every
  // call to GitHub, and no worker runs.
  // The tests act as the worker with it (see playwright.config.ts).
  WORKER_API_TOKEN: required("E2E_WORKER_TOKEN"),
  GITHUB_APP_ID: "12345",
  GITHUB_APP_SLUG: "agent-console-e2e",
  GITHUB_APP_PRIVATE_KEY_BASE64: Buffer.from(
    generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      type: "pkcs1",
      format: "pem",
    }),
  ).toString("base64"),
};

execFileSync(
  "pnpm",
  ["exec", "turbo", "run", "build", "--filter=web", "--filter=api"],
  // `next build` refuses NODE_ENV=test.
  { cwd: root, stdio: "inherit", env: { ...env, NODE_ENV: "production" } },
);

// Every test signs in from this address, so earlier runs must not count against the limit.
const Redis = createRequire(`${apiDir}/package.json`)("ioredis").default;
const redis = new Redis(redisUrl);
const limits = await redis.keys("rl:login:ip:*");
if (limits.length > 0) await redis.del(...limits);
await redis.quit();

// Jobs that earlier runs left queued or unfinished would count against today's budgets.
const { PrismaService } = createRequire(`${apiDir}/package.json`)(
  "./dist/prisma/prisma.service.js",
);
const prisma = new PrismaService(env.DATABASE_URL);
const leftOver = { status: "failed", finishedAt: new Date() };
const unfinished = { status: { in: ["queued", "running"] } };
await prisma.job.updateMany({ where: unfinished, data: leftOver });
await prisma.run.updateMany({ where: unfinished, data: leftOver });
// No model gateway reports costs here, so a job would keep its whole reservation.
await prisma.job.updateMany({ where: { costFinal: false }, data: { costUsd: 0, costFinal: true } });
await prisma.$disconnect();

execFileSync("node", ["dist/cli/create-admin.js"], {
  cwd: apiDir,
  stdio: "inherit",
  env: {
    ...env,
    ADMIN_EMAIL: required("E2E_ADMIN_EMAIL"),
    ADMIN_PASSWORD: required("E2E_ADMIN_PASSWORD"),
  },
});

const children = [
  spawn("node", ["--import", `${web}/e2e/stack/fake-github.mjs`, "dist/main.js"], {
    cwd: apiDir,
    stdio: "inherit",
    env,
  }),
  spawn("pnpm", ["exec", "next", "start", "-H", webUrl.hostname, "-p", webUrl.port], {
    cwd: web,
    stdio: "inherit",
    env: { ...env, NODE_ENV: "production" },
  }),
];
const stop = () => children.forEach((child) => child.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const child of children) {
  child.on("exit", (code) => {
    stop();
    process.exit(code ?? 1);
  });
}
