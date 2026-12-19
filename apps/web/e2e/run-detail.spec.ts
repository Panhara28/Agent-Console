import { expect, test } from "@playwright/test";
import { signInAndWait, startReview } from "./review";
import { startJob } from "./worker";

const HOSTILE = '<img src=x onerror="window.hacked=1">';

test("a run is followed live, from queued to its findings", async ({ page }) => {
  await signInAndWait(page);
  const { runId } = await startReview(page);

  const pipeline = page.getByRole("group", { name: "Pipeline" });
  await expect(pipeline).toContainText("queued");

  const report = await startJob(runId);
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
  await signInAndWait(page);
  await page.goto("/runs/00000000-0000-7000-8000-000000000000");
  await expect(page.getByText("There is no such run.")).toBeVisible();
});
