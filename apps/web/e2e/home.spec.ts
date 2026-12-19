import { expect, test } from "@playwright/test";
import { admin, signIn } from "./users";

test("home page shows the Agent Console heading", async ({ page }) => {
  await signIn(page, admin());
  await expect(page).toHaveURL("/");
  await expect(page).toHaveTitle("Agent Console");
  await expect(page.getByRole("heading", { level: 1, name: "Agent Console" })).toBeVisible();
});

test("responses carry baseline security headers", async ({ request }) => {
  const response = await request.get("/");
  const headers = response.headers();
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-powered-by"]).toBeUndefined();
});

test("pages run under a nonce-based Content-Security-Policy without violations", async ({
  page,
}) => {
  const problems: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });

  await signIn(page, admin());
  await expect(page).toHaveURL("/");
  const response = await page.reload();
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic';/);

  // The theme button only works if the scripts ran under the policy.
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("button", { name: "Toggle light or dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/light/);
  expect(problems).toEqual([]);
});

test("the sidebar opens each section", async ({ page }) => {
  await signIn(page, admin());
  const sections = ["Repositories", "Runs", "Findings", "Audit log", "Users"];
  for (const name of sections) {
    await page.locator('[data-slot="sidebar"]').getByRole("link", { name }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await expect(page).toHaveTitle(`${name} · Agent Console`);
  }
});
