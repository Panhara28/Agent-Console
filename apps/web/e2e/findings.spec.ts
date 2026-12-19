import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInAndWait, startReview } from "./review";
import { readyUser } from "./users";
import { explainRunOf, startJob } from "./worker";

const HOSTILE = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>';

test("an admin ignores a finding with a reason; a viewer can't", async ({ page, browser }) => {
  await signInAndWait(page);
  const { name, runId } = await startReview(page);
  const title = `${HOSTILE} ${randomBytes(6).toString("hex")}`;
  const report = await startJob(runId, { source: true });
  await report([
    {
      seq: 1,
      type: "finding",
      payload: {
        severity: "critical",
        category: HOSTILE,
        file: "javascript:alert(1)",
        line: 3,
        title,
        exploitScenario: `[click](javascript:alert(1)) ${HOSTILE}`,
        fix: `a\u202Eb ${HOSTILE}`,
      },
    },
    {
      seq: 2,
      type: "job_finished",
      payload: {
        outcome: "succeeded",
        usage: { turns: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
      },
    },
  ]);

  await page.goto("/findings");
  await page.getByLabel("Severity").selectOption("critical");
  const card = page.getByRole("article").filter({ hasText: title });
  await expect(card).toContainText(`e2e-org/${name}`);
  await expect(card).toContainText("a⟨U+202E⟩b");
  await expect(card.getByRole("button", { name: "Fix it" })).toBeDisabled();
  // Hostile text stays text: no element, no link, no script.
  await expect(page.locator("main img, main script, main a[href^='javascript']")).toHaveCount(0);
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);

  const viewer = await (await browser.newContext()).newPage();
  await signInAndWait(viewer, await readyUser("viewer"));
  await viewer.goto(`/runs/${runId}`);
  await expect(viewer.getByRole("button", { name: "Ignore" })).toBeDisabled();
  await viewer.getByRole("button", { name: "Explain", exact: true }).click();
  await expect(viewer.getByRole("button", { name: "Start explanation" })).toBeDisabled();
  await viewer.context().close();

  // Explain: asked for here, answered by the (played) worker, shown as text.
  await card.getByRole("button", { name: "Explain", exact: true }).click();
  await expect(card).toContainText("It hasn't been explained yet.");
  await card.getByRole("button", { name: "Start explanation" }).click();
  await expect(card).toContainText("Explaining…");
  const explain = await startJob(await explainRunOf(runId));
  await explain([
    {
      seq: 1,
      type: "job_finished",
      payload: {
        outcome: "succeeded",
        usage: { turns: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
        explanation: { exploitable: "no", text: `Not reachable. ${HOSTILE}` },
      },
    },
  ]);
  const explanation = card.getByRole("region", { name: "Explanation" });
  await expect(explanation).toContainText("Not exploitable");
  await expect(explanation).toContainText("Not reachable. <img src=x");
  await expect(card.getByRole("button", { name: "Explain again" })).toBeEnabled();
  await expect(page.locator("main img, main script")).toHaveCount(0);
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);

  await card.getByRole("button", { name: "Ignore" }).click();
  await card.getByRole("textbox").fill("too short");
  await card.getByRole("button", { name: "Ignore finding" }).click();
  await expect(card.getByRole("alert")).toHaveText("Give a reason of at least 10 characters.");
  await card.getByRole("textbox").fill("Test fixture, not reachable in production.");
  await card.getByRole("button", { name: "Ignore finding" }).click();
  await expect(card).toContainText("ignored");
  await expect(card.getByRole("button", { name: "Ignore" })).toBeDisabled();

  await page.getByLabel("Status").selectOption("open");
  await expect(card).toHaveCount(0);
  await page.getByLabel("Status").selectOption("ignored");
  await expect(card).toHaveCount(1);
});

test("Explain says why it can't start when the review's commit is unknown", async ({ page }) => {
  await signInAndWait(page);
  const { runId } = await startReview(page);
  const title = `unknown commit ${randomBytes(6).toString("hex")}`;
  // No source token is asked for, so the run never records the commit it read.
  const report = await startJob(runId);
  await report([
    {
      seq: 1,
      type: "finding",
      payload: {
        severity: "low",
        category: "test",
        file: "a.ts",
        line: 1,
        title,
        exploitScenario: "e",
        fix: "f",
      },
    },
    {
      seq: 2,
      type: "job_finished",
      payload: {
        outcome: "succeeded",
        usage: { turns: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
      },
    },
  ]);

  await page.goto(`/runs/${runId}`);
  const card = page.getByRole("article").filter({ hasText: title });
  await card.getByRole("button", { name: "Explain", exact: true }).click();
  await card.getByRole("button", { name: "Start explanation" }).click();
  await expect(card.getByRole("alert")).toHaveText("The reviewed commit isn't known");
});
