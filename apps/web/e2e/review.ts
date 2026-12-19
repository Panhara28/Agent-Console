import { randomBytes } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { admin, signIn } from "./users";

export const newName = () => `repo-${randomBytes(6).toString("hex")}`;

export const row = (page: Page, name: string) => page.getByRole("row").filter({ hasText: name });

export async function signInAndWait(page: Page, user = admin()) {
  await signIn(page, user);
  // Signing in loads the overview; wait for it before going elsewhere.
  await expect(page.getByRole("heading", { level: 1, name: "Agent Console" })).toBeVisible();
}

export async function connect(page: Page, name: string) {
  await page.getByLabel("Owner").fill("e2e-org");
  await page.getByLabel("Repository", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Connect repository" }).click();
}

/** The list is oldest first and paged, and a developer's test database holds many repositories. */
export async function reveal(page: Page, name: string) {
  const more = page.getByRole("button", { name: "Load more" });
  const found = row(page, name);
  await expect(found.or(more).first()).toBeVisible();
  while ((await found.count()) === 0) {
    await more.click();
    // Disabled while the next page loads, and gone after the last one.
    await expect(
      found.or(page.locator("button:enabled", { hasText: "Load more" })).first(),
    ).toBeVisible();
  }
}

/** As the signed-in admin: connects a new repository, starts a review and opens its run. */
export async function startReview(page: Page): Promise<{ name: string; runId: string }> {
  const name = newName();
  await page.goto("/repositories");
  await connect(page, name);
  await reveal(page, name);
  await row(page, name).getByRole("button", { name: "Run security review" }).click();
  await page.getByRole("link", { name: `e2e-org/${name}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: `e2e-org/${name}` })).toBeVisible();
  return { name, runId: new URL(page.url()).pathname.split("/").at(-1) ?? "" };
}
