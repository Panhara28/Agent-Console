import { expect, test } from "@playwright/test";

test("home page shows the Agent Console heading", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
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
