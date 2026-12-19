import { expect, test } from "@playwright/test";
import { admin, newUser, signIn } from "./users";

const overview = { level: 1, name: "Agent Console" } as const;

test("a visitor who isn't signed in is sent to the login page", async ({ page }) => {
  await page.goto("/runs");
  await expect(page).toHaveURL("/login");
});

test("a wrong password shows one message and stays on the page", async ({ page }) => {
  // A new address each run: failed attempts are counted per email.
  const email = `nobody-${Date.now()}@example.test`;
  await signIn(page, { email, password: "not-the-password" });
  await expect(page.getByRole("alert").first()).toHaveText("Invalid email or password.");
  await expect(page).toHaveURL("/login");
});

test("a new user must change their password before seeing anything", async ({ page }) => {
  const user = await newUser("viewer");
  await signIn(page, user);
  await expect(page).toHaveURL("/change-password");
  await page.goto("/runs");
  await expect(page).toHaveURL("/change-password");

  const next = `${user.password}-new`;
  await page.getByLabel("Current password").fill(user.password);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Repeat the new password").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("heading", overview)).toBeVisible();

  // A viewer gets no administration pages, in the sidebar or by address.
  const sidebar = page.locator('[data-slot="sidebar"]');
  await expect(sidebar.getByRole("link", { name: "Runs" })).toBeVisible();
  await expect(sidebar.getByRole("link", { name: "Users" })).toHaveCount(0);
  await page.goto("/users");
  await expect(page.getByText("Only admins can open this page.")).toBeVisible();
});

test("signing out in one tab signs out the other", async ({ context }) => {
  const first = await context.newPage();
  await signIn(first, admin());
  await expect(first.getByRole("heading", overview)).toBeVisible();
  const second = await context.newPage();
  await second.goto("/runs");
  await expect(second.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();

  await first.getByRole("button", { name: "Open user menu" }).click();
  await first.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(first).toHaveURL("/login");
  await expect(second).toHaveURL("/login");
});

test("signing in as someone else replaces the identity in other tabs", async ({ context }) => {
  const first = await context.newPage();
  await signIn(first, admin());
  await expect(first.getByRole("heading", overview)).toBeVisible();

  const other = await newUser("viewer");
  const second = await context.newPage();
  await signIn(second, other);
  await expect(second).toHaveURL("/change-password");

  // The first tab reloads, and now belongs to the new user, who must change their password.
  await expect(first).toHaveURL("/change-password");
});

test("an expired access cookie is refreshed without signing the user out", async ({
  page,
  context,
}) => {
  await signIn(page, admin());
  await expect(page.getByRole("heading", overview)).toBeVisible();

  const access = (await context.cookies()).filter((cookie) => cookie.name === "__Host-ac_at");
  expect(access).toHaveLength(1);
  await context.clearCookies({ name: access[0]!.name });

  await page.goto("/runs");
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible();
  expect((await context.cookies()).map((cookie) => cookie.name)).toContain(access[0]!.name);
});
