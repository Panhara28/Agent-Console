import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInAndWait, startReview } from "./review";
import { readyUser } from "./users";
import { planRunOf, startJob } from "./worker";

const HOSTILE = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>';
const usage = { turns: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.01 };

test("a plan is written, shown as text, refused to its requester, and rejected by another approver", async ({
  page,
  browser,
}) => {
  await signInAndWait(page);
  const { runId } = await startReview(page);
  const title = `Injection ${randomBytes(6).toString("hex")}`;
  const review = await startJob(runId, { source: true });
  await review([
    {
      seq: 1,
      type: "finding",
      payload: {
        severity: "critical",
        category: "injection",
        file: "src/a.ts",
        line: 3,
        title,
        exploitScenario: "x",
        fix: "y",
      },
    },
    { seq: 2, type: "job_finished", payload: { outcome: "succeeded", usage } },
  ]);

  await page.goto("/findings");
  await page.getByLabel("Severity").selectOption("critical");
  const card = page.getByRole("article").filter({ hasText: title });
  await card.getByRole("button", { name: "Fix it" }).click();
  await expect(card).toContainText("Nothing is changed until an approver approves the plan");
  await card.getByRole("button", { name: "Write a plan" }).click();
  await expect(card).toContainText("Writing a plan…");
  await expect(card).toContainText("fixing");

  // The (played) worker answers with a plan whose text tries to be markup.
  const plan = await startJob(await planRunOf(runId));
  await plan([
    {
      seq: 1,
      type: "job_finished",
      payload: {
        outcome: "succeeded",
        usage,
        plan: {
          summary: `Use the helper ${HOSTILE}`,
          text: `Change a.ts.\u202E ${HOSTILE}`,
          files: ["src/a.ts", "src/a.test.ts"],
        },
      },
    },
  ]);
  const fix = card.getByRole("region", { name: "Fix" });
  await expect(fix).toContainText("Use the helper <img src=x");
  await expect(fix).toContainText("⟨U+202E⟩");
  await expect(fix).toContainText("src/a.test.ts");
  await expect(page.locator("main img, main script")).toHaveCount(0);
  expect(await page.evaluate(() => "hacked" in window)).toBe(false);

  // The person who asked for the plan can't approve it.
  await fix.getByRole("button", { name: "Approve plan" }).click();
  await fix.getByRole("button", { name: "Approve and write the fix" }).click();
  await expect(fix.getByRole("alert")).toContainText("Another approver has to decide");

  // A viewer sees the plan, and that it waits.
  const viewer = await (await browser.newContext()).newPage();
  await signInAndWait(viewer, await readyUser("viewer"));
  await viewer.goto("/findings");
  await viewer.getByLabel("Severity").selectOption("critical");
  const seen = viewer.getByRole("article").filter({ hasText: title });
  await seen.getByRole("button", { name: "Fix it" }).click();
  await expect(seen).toContainText("Waiting for an approver");
  await expect(seen.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
  await viewer.context().close();

  // Another approver rejects it, with a reason.
  const other = await (await browser.newContext()).newPage();
  await signInAndWait(other, await readyUser("approver"));
  await other.goto("/findings");
  await other.getByLabel("Severity").selectOption("critical");
  const theirs = other.getByRole("article").filter({ hasText: title });
  await theirs.getByRole("button", { name: "Fix it" }).click();
  await theirs.getByRole("button", { name: "Reject plan" }).click();
  await theirs.getByRole("textbox").fill("too short");
  await theirs.getByRole("button", { name: "Reject the plan" }).click();
  await expect(theirs.getByRole("alert")).toHaveText("Give a reason of at least 10 characters.");
  await theirs.getByRole("textbox").fill("The change is wider than the finding needs.");
  await theirs.getByRole("button", { name: "Reject the plan" }).click();
  await expect(theirs).toContainText("The plan was rejected. Nothing was changed.");
  await expect(theirs.getByRole("button", { name: "Write a new plan" })).toBeEnabled();
  await other.context().close();

  // The finding is open again, and the first page learns of it.
  await page.reload();
  await page.getByLabel("Severity").selectOption("critical");
  await expect(card).toContainText("open");
  await card.getByRole("button", { name: "Fix it" }).click();
  await expect(card).toContainText("The plan was rejected");
});
