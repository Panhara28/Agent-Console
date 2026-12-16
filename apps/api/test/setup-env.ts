import { generateKeyPairSync } from "node:crypto";

// Runs before every e2e test file (jest setupFiles).
// e2e tests write to and clean up a real database, so refuse anything that isn't a test database.

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("e2e tests need DATABASE_URL pointing at a database whose name ends in _test");
}
const databaseName = new URL(databaseUrl).pathname.replace(/^\//, "");
if (!databaseName.endsWith("_test")) {
  throw new Error(
    `Refusing to run e2e tests against "${databaseName}": the name must end in _test`,
  );
}

if (!process.env.REDIS_URL) {
  throw new Error("e2e tests need REDIS_URL (see README: local API e2e)");
}

// CI doesn't set WEB_ORIGIN; the e2e tests send this origin.
process.env.WEB_ORIGIN ??= "http://localhost:3000";
process.env.NODE_ENV ??= "test";
// CI sets its own; locally any value works, because the tests sign with whatever the app uses.
process.env.GITHUB_WEBHOOK_SECRET ??= "e2e-only-webhook-secret";
process.env.WORKER_API_TOKEN ??= "e2e-only-worker-token-0123456789abcdef";
// A throwaway App key per test file. GitHub itself is never called (see createTestApp).
if (!process.env.GITHUB_APP_PRIVATE_KEY_BASE64) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = "12345";
  process.env.GITHUB_APP_SLUG = "agent-console-e2e";
  process.env.GITHUB_APP_PRIVATE_KEY_BASE64 = Buffer.from(
    privateKey.export({ type: "pkcs1", format: "pem" }),
  ).toString("base64");
}
