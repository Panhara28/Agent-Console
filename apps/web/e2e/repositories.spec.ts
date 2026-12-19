import { expect, test, type Page } from "@playwright/test";
import { connect, newName, reveal, row, signInAndWait } from "./review";
import { admin, readyUser, type TestUser } from "./users";

async function signInAndOpen(page: Page, user: TestUser) {
  await signInAndWait(page, user);
  await openRepositories(page);
}

async function openRepositories(page: Page) {
  await page.goto("/repositories");
  await expect(page.getByRole("heading", { level: 1, name: "Repositories" })).toBeVisible();
}

test("an admin connects a repository, starts one review, and disables it", async ({ page }) => {
  const name = newName();
  await signInAndOpen(page, admin());
  await connect(page, name);
  await reveal(page, name);
  await expect(row(page, name)).toContainText("active");

  await row(page, name).getByRole("button", { name: "Run security review" }).click();
  await expect(page).toHaveURL("/runs");
  await expect(row(page, name)).toContainText("queued");

  await page.getByLabel("Status").selectOption("failed");
  await expect(row(page, name)).toHaveCount(0);
  await page.getByLabel("Status").selectOption("queued");
  await expect(row(page, name)).toHaveCount(1);

  await openRepositories(page);
  await reveal(page, name);
  await row(page, name).getByRole("button", { name: "Run security review" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "This repository already has a review queued or running.",
  );

  await row(page, name).getByRole("button", { name: "Disable" }).click();
  await row(page, name).getByRole("button", { name: "Confirm disable" }).click();
  await expect(row(page, name)).toContainText("disabled");
  await expect(row(page, name).getByRole("button", { name: "Run security review" })).toBeDisabled();
});

test("a repository without the App gets a link to install it", async ({ page }) => {
  await signInAndOpen(page, admin());
  await connect(page, `missing-${newName()}`);
  await expect(page.getByRole("link", { name: "Install the App" })).toHaveAttribute(
    "href",
    /^https:\/\/github\.com\//,
  );
});

test("a viewer sees repositories but can't change or review them", async ({ page, browser }) => {
  const name = newName();
  const adminPage = await (await browser.newContext()).newPage();
  await signInAndOpen(adminPage, admin());
  await connect(adminPage, name);
  await reveal(adminPage, name);
  await adminPage.context().close();

  await signInAndOpen(page, await readyUser("viewer"));
  await reveal(page, name);
  await expect(row(page, name).getByRole("button", { name: "Run security review" })).toBeDisabled();
  await expect(row(page, name).getByRole("button", { name: "Disable" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Connect repository" })).toHaveCount(0);
});
