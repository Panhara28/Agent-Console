import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { admin, signIn } from "./users";
import { startJob } from "./worker";

const HOSTILE = '<img src=x onerror="window.hacked=1">';

test("a run is followed live, from queued to its findings", async ({ page }) => {
  const name = `repo-${randomBytes(6).toString("hex")}`;
  await signIn(page, admin());
  await expect(page.getByRole("heading", { level: 1, name: "Agent Console" })).toBeVisible();

  await page.goto("/repositories");
  await page.getByLabel("Owner").fill("e2e-org");
  await page.getByLabel("Repository", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Connect repository" }).click();
  const row = page.getByRole("row").filter({ hasText: name });
  // The list is oldest first and paged.
  await expect(async () => {
    const more = page.getByRole("button", { name: "Load more" });
    if (await more.isVisible()) await more.click();
    await expect(row).toBeVisible({ timeout: 1000 });
  }).toPass();
  await row.getByRole("button", { name: "Run security review" }).click();
  await page.getByRole("link", { name: `e2e-org/${name}` }).click();

  await expect(page.getByRole("heading", { level: 1, name: `e2e-org/${name}` })).toBeVisible();
  const pipeline = page.getByRole("group", { name: "Pipeline" });
  await expect(pipeline).toContainText("queued");

  const report = await startJob(new URL(page.url()).pathname.split("/").at(-1) ?? "");
  await expect(pipeline).toContainText("running");
  await report([
    { seq: 1, type: "stage_changed", payload: { stage: "security_review" } },
    { seq: 2, type: "log", payload: { source: "agent", text: `${HOSTILE} a\u202Eb` } },
  ]);
  const log = page.getByRole("log", { name: "Run log" });
  await expect(log).toContainText(`${HOSTILE} a⟨U+202E⟩b`);

  await report([
    {
      seq: 3,
      type: "finding",
      payload: {
        severity: "high",
        category: "injection",
        file: "src/a.ts",
        line: 7,
        title: "SQL built from input",
        exploitScenario: HOSTILE,
        fix: "Use parameters",
      },
    },
  ]);
  await expect(page.getByText("1 reported so far.")).toBeVisible();
  await report([
    {
      seq: 4,
      type: "job_finished",
      payload: {
        outcome: "succeeded",
        usage: { turns: 3, inputTokens: 100, outputTokens: 20, costUsd: 0.1 },
      },
    },
  ]);
  await expect(pipeline).toContainText("succeeded");
  await expect(page.getByRole("article")).toContainText("SQL built from input");
  await expect(page.getByRole("article")).toContainText(HOSTILE);
  await expect(log).toContainText("a⟨U+202E⟩b");
  // Nothing in the agent's text became markup.
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);
  await expect(page.locator("main img")).toHaveCount(0);
});

test("an unknown run says so", async ({ page }) => {
  await signIn(page, admin());
  await expect(page.getByRole("heading", { level: 1, name: "Agent Console" })).toBeVisible();
  await page.goto("/runs/00000000-0000-7000-8000-000000000000");
  await expect(page.getByText("There is no such run.")).toBeVisible();
});
