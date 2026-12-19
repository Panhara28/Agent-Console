import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { reveal, row, signInAndWait } from "./review";
import { admin, readyUser } from "./users";

test("an admin creates a user, changes their role, disables them; the log says so", async ({
  page,
}) => {
  const email = `made-${randomBytes(6).toString("hex")}@example.test`;
  await signInAndWait(page);
  await page.goto("/users");

  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Initial password").fill("short");
  await page.getByRole("button", { name: "Create user" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("at least 12 characters");
  await page.getByLabel("Initial password").fill(`pw-${randomBytes(12).toString("hex")}`);
  await page.getByRole("button", { name: "Create user" }).click();

  await reveal(page, email);
  await expect(row(page, email)).toContainText("active");
  await page.getByLabel(`Role of ${email}`).selectOption("operator");
  await row(page, email).getByRole("button", { name: "Save role" }).click();
  await expect(row(page, email).getByRole("button", { name: "Save role" })).toHaveCount(0);
  await expect(page.getByLabel(`Role of ${email}`)).toHaveValue("operator");

  await row(page, email).getByRole("button", { name: "Disable" }).click();
  await row(page, email).getByRole("button", { name: "Confirm disable" }).click();
  await expect(row(page, email)).toContainText("disabled");
  await row(page, email).getByRole("button", { name: "Enable" }).click();
  await expect(row(page, email)).toContainText("active");

  await page.goto("/audit");
  for (const action of ["user.created", "user.role_changed", "user.disabled", "user.enabled"]) {
    await expect(row(page, action).first()).toContainText(admin().email);
  }
});

test("an admin can't change their own account here", async ({ page }) => {
  await signInAndWait(page);
  await page.goto("/users");
  await reveal(page, admin().email);
  await expect(page.getByLabel(`Role of ${admin().email}`)).toBeDisabled();
  await expect(row(page, admin().email).getByRole("button", { name: "Disable" })).toBeDisabled();
});

test("other roles are told these pages are for admins", async ({ page }) => {
  await signInAndWait(page, await readyUser("approver"));
  for (const path of ["/users", "/audit"]) {
    await page.goto(path);
    await expect(page.getByText("Only admins can open this page.")).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
  }
});
