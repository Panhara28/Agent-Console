// The e2e stack: the real API on a test database, one admin, and the built web app.
import { execFileSync, spawn } from "node:child_process";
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
const database = new URL(required("DATABASE_URL")).pathname.slice(1);
if (!database.endsWith("_test")) {
  throw new Error(`Refusing to run web e2e tests against "${database}": it must end in _test`);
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
  spawn("node", ["dist/main.js"], { cwd: apiDir, stdio: "inherit", env }),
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
