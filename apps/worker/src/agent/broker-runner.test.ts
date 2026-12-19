import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { BrokerJobQuery, BrokerLine, JobUsage } from "@agent-console/shared";
import type { Source } from "../source/github-source.js";
import type { AgentEvent, AgentRequest, AgentResult } from "./agent-runner.js";
import { BrokerError, type BrokerClient } from "./broker-client.js";
import { BrokerRunner } from "./broker-runner.js";

const FIXTURES = fileURLToPath(new URL("../../test/fixtures", import.meta.url));
const JOB = "019b2c1e-0000-7000-8000-000000000001";
const COMMIT = "a".repeat(40);
const source: Source = {
  commitSha: COMMIT,
  entries: [{ path: "a.ts", sha: "b".repeat(40), kind: "file" }],
  tarball: Buffer.from("tarball"),
};
const limits = { maxTurns: 60, maxCostUsd: 5, timeLimitSeconds: 1800 };
const gatewayUsage: JobUsage = { turns: 7, inputTokens: 900, outputTokens: 90, costUsd: 0.42 };
const checked = JSON.stringify({
  type: "source_checked",
  check: { ok: true, files: 1, notReviewed: [] },
});
const end = (over: Partial<Extract<BrokerLine, { t: "end" }>> = {}): BrokerLine => ({
  t: "end",
  reason: "exited",
  exitCode: 0,
  usage: gatewayUsage,
  usageKnown: true,
  ...over,
});
const out = (line: string): BrokerLine => ({ t: "out", line });
const recording = async (name: string) =>
  (await readFile(`${FIXTURES}/${name}.jsonl`, "utf8")).split("\n").filter(Boolean).map(out);

/** A broker that answers with these lines, and records what it was asked. */
function fakeBroker(lines: BrokerLine[] | (() => AsyncGenerator<BrokerLine>), free = true) {
  const calls: { jobId: string; query: BrokerJobQuery; input: Buffer }[] = [];
  const client: BrokerClient = {
    slotFree: async () => free,
    run: (jobId, query, input) => {
      calls.push({ jobId, query, input });
      if (typeof lines === "function") return lines();
      return (async function* () {
        yield* lines;
      })();
    },
  };
  return { client, calls };
}

const explained = {
  severity: "high" as const,
  category: "injection",
  file: "a.ts",
  line: 1,
  title: "t",
  exploitScenario: "",
  fix: "",
};

async function run(
  client: BrokerClient,
  request: Partial<Pick<AgentRequest, "type" | "finding">> = {},
) {
  const events: AgentEvent[] = [];
  const stream = new BrokerRunner(client).run({
    jobId: JOB,
    type: "security_review",
    ...request,
    limits,
    source,
    signal: new AbortController().signal,
  });
  for (;;) {
    const step = await stream.next();
    if (step.done) return { events, result: step.value as AgentResult };
    events.push(step.value);
  }
}

describe("BrokerRunner", () => {
  it("sends the finding of an explain job in the sandbox's input, and a review's has none", async () => {
    const lines = [out(checked), end()];
    const explain = fakeBroker(lines);
    await run(explain.client, { type: "explain_finding", finding: explained });
    const input = explain.calls[0]?.input as Buffer;
    const list = JSON.parse(input.subarray(4, 4 + input.readUInt32BE(0)).toString("utf8"));
    expect(explain.calls[0]?.query.type).toBe("explain_finding");
    expect(list.finding).toEqual(explained);
    const review = fakeBroker(lines);
    await run(review.client);
    const plain = review.calls[0]?.input as Buffer;
    expect(plain.subarray(4, 4 + plain.readUInt32BE(0)).toString("utf8")).not.toContain("finding");
  });

  it("runs a review and records the gateway's cost as final", async () => {
    const lines = [
      out(checked),
      { t: "usage", usage: gatewayUsage } as BrokerLine,
      ...(await recording("review-success")),
      end(),
    ];
    const { client, calls } = fakeBroker(lines);
    const { events, result } = await run(client);
    expect(events[0]).toEqual({
      type: "source_checked",
      check: { ok: true, files: 1, notReviewed: [] },
    });
    expect(result).toMatchObject({
      outcome: "completed",
      usage: { costUsd: 0.42, costFinal: true, turns: 7 },
    });
    // The CLI's count and the gateway's: the larger of each.
    const usages = events.flatMap((event) => (event.type === "usage" ? [event.usage] : []));
    expect(usages.at(-1)?.costUsd).toBeGreaterThanOrEqual(0.42);
    expect(calls[0]?.query).toEqual({ type: "security_review", ...limits });
    // The input is the framed list and the tarball, unopened.
    const input = calls[0]?.input ?? Buffer.alloc(0);
    const listLength = input.readUInt32BE(0);
    expect(JSON.parse(input.subarray(4, 4 + listLength).toString())).toEqual({
      commitSha: COMMIT,
      entries: source.entries,
    });
    expect(input.subarray(4 + listLength).toString()).toBe("tarball");
  });

  it("counts the whole cap when the gateway couldn't say what the job cost", async () => {
    const unknown = end({ usage: { ...gatewayUsage, costUsd: 5 }, usageKnown: false });
    const { client } = fakeBroker([out(checked), ...(await recording("review-success")), unknown]);
    expect((await run(client)).result).toMatchObject({ usage: { costUsd: 5, costFinal: false } });
  });

  it("fails a successful result when the CLI exits with an error", async () => {
    const { client } = fakeBroker([
      out(checked),
      ...(await recording("review-success")),
      end({ exitCode: 1 }),
    ]);
    expect((await run(client)).result).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("code 1"),
    });
  });

  it("fails the job at the sandbox's time limit", async () => {
    const { client } = fakeBroker([out(checked), end({ reason: "time_limit", exitCode: null })]);
    expect((await run(client)).result).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("time limit"),
    });
  });

  it("reports a refused archive and a failed file check", async () => {
    const refused = JSON.stringify({
      type: "archive_rejected",
      reason: "A link points outside the repository",
    });
    expect(
      (await run(fakeBroker([out(refused), end({ exitCode: 1 })]).client)).result,
    ).toMatchObject({
      outcome: "failed",
      detail: "The sandbox refused the archive: A link points outside the repository",
    });
    const check = { ok: false, missing: ["a.ts"], changed: [], unexpected: [] };
    const mismatch = JSON.stringify({ type: "source_checked", check });
    expect((await run(fakeBroker([out(mismatch), end({ exitCode: 1 })]).client)).result).toEqual({
      outcome: "source_rejected",
      check,
    });
  });

  it("refuses a sandbox whose first line isn't its source check", async () => {
    const forged = (await recording("review-success"))[0] ?? out("{}");
    await expect(run(fakeBroker([forged, end()]).client)).rejects.toThrow(BrokerError);
  });

  it("fails when the broker ends before the sandbox checked the source", async () => {
    const { result } = await run(
      fakeBroker([
        end({
          reason: "failed",
          exitCode: null,
          usageKnown: false,
          usage: { ...gatewayUsage, costUsd: 5 },
        }),
      ]).client,
    );
    expect(result).toMatchObject({ outcome: "failed", usage: { costUsd: 5, costFinal: false } });
  });

  it("is ready only when the broker has a free slot", async () => {
    expect(await new BrokerRunner(fakeBroker([], true).client).ready()).toBe(true);
    expect(await new BrokerRunner(fakeBroker([], false).client).ready()).toBe(false);
  });
});
