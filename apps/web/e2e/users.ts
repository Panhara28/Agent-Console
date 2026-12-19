import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { type APIResponse, expect, request, type Page } from "@playwright/test";
import type { Role } from "@agent-console/shared";

export interface TestUser {
  email: string;
  password: string;
}

const env = (name: string) => process.env[name] ?? "";

export const admin = (): TestUser => ({
  email: env("E2E_ADMIN_EMAIL"),
  password: env("E2E_ADMIN_PASSWORD"),
});

/**
 * Every test signs in from one address, which the API allows 20 times in 15 minutes. Only this
 * counter is cleared, in the test Redis (see stack/start.mjs).
 */
async function resetLoginLimit(): Promise<void> {
  const Redis = createRequire(resolve(__dirname, "../../api/package.json"))("ioredis").default;
  const redis = new Redis(env("REDIS_URL"));
  const keys: string[] = await redis.keys("rl:login:ip:*");
  if (keys.length > 0) await redis.del(...keys);
  await redis.quit();
}

// Playwright's request context won't send Secure cookies over http, so pass them by hand.
const cookiesOf = (response: APIResponse) =>
  response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .map((header) => header.value.split(";")[0])
    .join("; ");

const password = () => `pw-${randomBytes(16).toString("hex")}`;

/** A user made by the admin through the API, so one who must still change their password. */
export async function newUser(role: Role): Promise<TestUser> {
  await resetLoginLimit();
  const context = await request.newContext({
    baseURL: env("E2E_API_URL"),
    extraHTTPHeaders: { Origin: env("E2E_WEB_URL") },
  });
  const login = await context.post("/auth/login", { data: admin() });
  expect(login.status()).toBe(200);
  const cookie = cookiesOf(login);
  const user = { email: `${randomBytes(8).toString("hex")}@example.test`, password: password() };
  const created = await context.post("/users", {
    data: { ...user, role },
    headers: { Cookie: cookie },
  });
  expect(created.status()).toBe(201);
  await context.dispose();
  return user;
}

export async function signIn(page: Page, user: TestUser): Promise<void> {
  await resetLoginLimit();
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** A user who has already chosen their own password. */
export async function readyUser(role: Role): Promise<TestUser> {
  const user = await newUser(role);
  const next = { email: user.email, password: `${user.password}-own` };
  const context = await request.newContext({
    baseURL: env("E2E_API_URL"),
    extraHTTPHeaders: { Origin: env("E2E_WEB_URL") },
  });
  await resetLoginLimit();
  const login = await context.post("/auth/login", { data: user });
  expect(login.status()).toBe(200);
  const cookie = cookiesOf(login);
  const changed = await context.post("/auth/password", {
    data: { currentPassword: user.password, newPassword: next.password },
    headers: { Cookie: cookie },
  });
  expect(changed.status()).toBe(204);
  await context.dispose();
  return next;
}
