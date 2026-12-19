import { randomBytes } from "node:crypto";
import { expect, request, type Page } from "@playwright/test";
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

const password = () => `pw-${randomBytes(16).toString("hex")}`;

/** A user made by the admin through the API, so one who must still change their password. */
export async function newUser(role: Role): Promise<TestUser> {
  const context = await request.newContext({
    baseURL: env("E2E_API_URL"),
    extraHTTPHeaders: { Origin: env("E2E_WEB_URL") },
  });
  const login = await context.post("/auth/login", { data: admin() });
  expect(login.status()).toBe(200);
  // Playwright's request context won't send Secure cookies over http, so pass them by hand.
  const cookie = login
    .headersArray()
    .filter((header) => header.name.toLowerCase() === "set-cookie")
    .map((header) => header.value.split(";")[0])
    .join("; ");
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
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password").fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
