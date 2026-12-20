import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { JobEvent, JobUsage, SourceTokenResponse } from "@agent-console/shared";
import {
  type AgentEvent,
  type AgentRequest,
  type AgentResult,
  type AgentRunner,
  NO_USAGE,
} from "../agent/agent-runner.js";
import { type Source, SourceError } from "../source/github-source.js";
import {
  type ApiClient,
  ApiConflictError,
  ApiRefusedError,
  ApiUnavailableError,
} from "./api-client.js";
import { runJob } from "./run-job.js";

const JOB = "019b2c1e-0000-7000-8000-000000000001";
const LEASE = "019b2c1e-0000-7000-8000-000000000002";
const usage: JobUsage = { turns: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.5 };
const grant: SourceTokenResponse = {
  token: "ghs_run-job-canary",
  expiresAt: "",
  owner: "o",
  name: "r",
  commitSha: "a".repeat(40),
};
const source: Source = { commitSha: grant.commitSha, entries: [], tarball: Buffer.from("x") };
const finding = {
  severity: "high" as const,
  category: "injection",
  file: "a.ts",
  line: 1,
  title: "t",
  exploitScenario: "",
  fix: "",
};
const answer = (value: unknown) => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));

type Run = (request: AgentRequest) => AsyncGenerator<AgentEvent, AgentResult, void>;
const checked: AgentEvent = {
  type: "source_checked",
  check: { ok: true, files: 1, notReviewed: [] },
};
const returns = (result: AgentResult): Run =>
  async function* () {
    if (result.outcome !== "source_rejected") yield checked;
    return result;
  };

interface Options {
  run?: Run;
  limits?: object;
  api?: Partial<ApiClient>;
  download?: (grant: SourceTokenResponse, signal?: AbortSignal) => Promise<Source>;
  stopGraceMs?: number;
  ready?: () => Promise<boolean>;
}

function setup({ run = returns({ outcome: "completed", text: "", usage }), ...over }: Options) {
  const events: JobEvent[] = [];
  const logged: string[] = [];
  const shutdown = new AbortController();
  const requests: AgentRequest[] = [];
  const api = {
    start: async () => ({
      jobId: JOB,
      runId: JOB,
      type: "security_review",
      leaseId: LEASE,
      leaseExpiresAt: "",
      limits: { maxTurns: 3, maxCostUsd: 5, timeLimitSeconds: 60, ...over.limits },
    }),
    sourceToken: async () => grant,
    sendEvents: async (_jobId: string, request: { events: JobEvent[] }) => {
      events.push(...request.events);
      return { lastSeq: events.length, leaseExpiresAt: null };
    },
    ...over.api,
  } as unknown as ApiClient;
  const runner: AgentRunner = {
    run: (request) => {
      requests.push(request);
      return run(request);
    },
    ...(over.ready ? { ready: over.ready } : {}),
  };
  const done = () =>
    runJob(JOB, {
      api,
      runner,
      source: { download: over.download ?? (async () => source) },
      log: (level, msg, fields) => void logged.push(`${level} ${msg} ${JSON.stringify(fields)}`),
      shutdown: shutdown.signal,
      stopGraceMs: over.stopGraceMs ?? 1_000,
      reporterTimes: { flushMs: 1, heartbeatMs: 10, retryMs: 1 },
      retryMs: 1,
    });
  return {
    done,
    events,
    logged,
    requests,
    shutdown,
    end: () => {
      const last = events.at(-1);
      return last?.type === "job_finished" ? last.payload : undefined;
    },
    logs: () => events.flatMap((event) => (event.type === "log" ? [event.payload.text] : [])),
  };
}

describe("runJob", () => {
  it("leaves the job queued when the sandbox is busy", async () => {
    let started = false;
    const job = setup({
      ready: async () => false,
      api: {
        start: async () => {
          started = true;
          throw new Error("must not start");
        },
      },
    });
    await job.done();
    expect(started).toBe(false);
    expect(job.requests).toHaveLength(0);
    expect(job.logged.join("\n")).toContain("the sandbox is busy");
  });

  it("starts the job when the sandbox is free", async () => {
    const job = setup({ ready: async () => true });
    await job.done();
    expect(job.requests).toHaveLength(1);
    expect(job.end()).toBeDefined();
  });

  describe("explaining a finding", () => {
    const explainJob = (over: object = {}) => ({
      jobId: JOB,
      runId: JOB,
      type: "explain_finding" as const,
      leaseId: LEASE,
      leaseExpiresAt: "",
      limits: { maxTurns: 3, maxCostUsd: 1, timeLimitSeconds: 60 },
      finding,
      ...over,
    });
    const explained = (text: string): Run =>
      returns({
        outcome: "completed",
        text: answer({ exploitable: "no", text }),
        usage,
      });

    it("gives the agent the finding, and reports its verdict and text", async () => {
      const job = setup({
        api: { start: async () => explainJob() },
        run: explained("Not reachable."),
      });
      await job.done();
      expect(job.requests).toHaveLength(1);
      expect(job.requests[0]).toMatchObject({ type: "explain_finding", finding });
      expect(job.events.some((event) => event.type === "finding")).toBe(false);
      expect(job.end()).toMatchObject({
        outcome: "succeeded",
        explanation: { exploitable: "no", text: "Not reachable." },
      });
    });

    it("fails an answer that is a review's, without keeping it", async () => {
      const job = setup({
        api: { start: async () => explainJob() },
        run: returns({ outcome: "completed", text: answer({ findings: [finding] }), usage }),
      });
      await job.done();
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "invalid_output" });
    });

    it.each([
      ["an explain job without a finding", explainJob({ finding: undefined })],
      ["a review that comes with a finding", explainJob({ type: "security_review" })],
    ])("refuses %s, without running an agent", async (_, started) => {
      const job = setup({ api: { start: async () => started } });
      await job.done();
      expect(job.requests).toHaveLength(0);
      expect(job.end()).toMatchObject({
        outcome: "failed",
        reason: "agent_error",
        usage: { costUsd: 0, costFinal: true },
      });
    });
  });

  describe("planning and implementing a fix", () => {
    const plan = { summary: "Escape it.", text: "Use the helper.", files: ["a.ts"] };
    const jobOf = (type: "plan_fix" | "implement_fix", over: object = {}) => ({
      jobId: JOB,
      runId: JOB,
      type,
      leaseId: LEASE,
      leaseExpiresAt: "",
      limits: { maxTurns: 3, maxCostUsd: 1, timeLimitSeconds: 60 },
      finding,
      ...(type === "implement_fix" ? { plan } : {}),
      ...over,
    });
    const changeSet = {
      summary: "Escaped.",
      files: [{ path: "a.ts", action: "modify" as const, mode: "100644" as const, content: "x" }],
    };
    const implemented = (change: unknown): Run =>
      returns({ outcome: "completed", text: "done", usage, change } as AgentResult);
    const stages = (events: JobEvent[]) =>
      events.flatMap((event) => (event.type === "stage_changed" ? [event.payload.stage] : []));

    it("reports a plan, in the plan stage, and gives the agent the finding", async () => {
      const job = setup({
        api: { start: async () => jobOf("plan_fix") },
        run: returns({ outcome: "completed", text: answer(plan), usage }),
      });
      await job.done();
      expect(job.requests[0]).toMatchObject({ type: "plan_fix", finding });
      expect(job.requests[0]?.plan).toBeUndefined();
      expect(stages(job.events)).toEqual(["plan"]);
      expect(job.end()).toMatchObject({ outcome: "succeeded", plan });
    });

    it.each([
      ["a review's answer", answer({ findings: [] })],
      ["a plan that names a protected path", answer({ ...plan, files: [".github/ci.yml"] })],
      ["no answer", "I'd change a.ts."],
    ])("fails a plan job with %s", async (_, text) => {
      const job = setup({
        api: { start: async () => jobOf("plan_fix") },
        run: returns({ outcome: "completed", text, usage }),
      });
      await job.done();
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "invalid_output" });
    });

    it("gives an implementation the finding and the plan, then sends the change set before it reports", async () => {
      const order: string[] = [];
      const job = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async (jobId: string, leaseId: string, set: unknown) => {
            order.push(`change-set ${jobId === JOB} ${leaseId === LEASE} ${set === changeSet}`);
            return { files: 1 };
          },
          sendEvents: async (_id: string, request: { events: JobEvent[] }) => {
            for (const event of request.events) {
              if (event.type === "job_finished") order.push("finished");
            }
            return { lastSeq: 99, leaseExpiresAt: null };
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await job.done();
      expect(job.requests[0]).toMatchObject({ type: "implement_fix", finding, plan });
      expect(order).toEqual(["change-set true true true", "finished"]);
    });

    it("reports the implementation in the code stage, with no plan or explanation", async () => {
      const job = setup({
        api: { start: async () => jobOf("implement_fix"), changeSet: async () => ({ files: 1 }) },
        run: implemented({ ok: true, changeSet }),
      });
      await job.done();
      expect(stages(job.events)).toEqual(["code"]);
      expect(job.end()).toEqual({ outcome: "succeeded", usage: expect.anything() });
    });

    it.each([
      ["the sandbox refused the edits", { ok: false, reason: "Edit 1: nope" }, /Edit 1: nope/],
      ["the sandbox gave no change", undefined, /gave no change/],
    ])("fails an implementation when %s", async (_, change, detail) => {
      let sent = false;
      const job = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            sent = true;
            return { files: 1 };
          },
        },
        run: implemented(change),
      });
      await job.done();
      expect(sent).toBe(false);
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "invalid_output" });
      expect(job.logs().join("\n")).toMatch(detail);
    });

    it.each(["plan_fix", "implement_fix"] as const)(
      "refuses a %s job that comes without what it needs",
      async (type) => {
        const job = setup({
          api: {
            start: async () =>
              jobOf(type, type === "plan_fix" ? { finding: undefined } : { plan: undefined }),
          },
        });
        await job.done();
        expect(job.requests).toHaveLength(0);
        expect(job.end()).toMatchObject({ outcome: "failed", reason: "agent_error" });
      },
    );

    it("refuses a plan job that also carries a plan", async () => {
      const job = setup({ api: { start: async () => jobOf("plan_fix", { plan }) } });
      await job.done();
      expect(job.requests).toHaveLength(0);
    });

    it("sends the change set again when the API didn't answer, and fails when it keeps not answering", async () => {
      let tries = 0;
      const flaky = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            tries += 1;
            if (tries < 3) throw new ApiUnavailableError(503);
            return { files: 1 };
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await flaky.done();
      expect(tries).toBe(3);
      expect(flaky.end()).toMatchObject({ outcome: "succeeded" });

      tries = 0;
      const down = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            tries += 1;
            throw new ApiUnavailableError(503);
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await down.done();
      expect(tries).toBe(3);
      expect(down.end()).toMatchObject({ outcome: "failed", reason: "agent_error" });
    });

    it.each(["not_approved", "change_set_already_received"] as const)(
      "fails the job once, without trying again, when the API says %s",
      async (code) => {
        let tries = 0;
        const job = setup({
          api: {
            start: async () => jobOf("implement_fix"),
            changeSet: async () => {
              tries += 1;
              throw new ApiConflictError(code);
            },
          },
          run: implemented({ ok: true, changeSet }),
        });
        await job.done();
        expect(tries).toBe(1);
        expect(job.end()).toMatchObject({ outcome: "failed", reason: "agent_error" });
      },
    );

    it("fails a change set that is too large to send without sending it", async () => {
      let sent = false;
      const big = {
        summary: "s",
        files: Array.from({ length: 5 }, (_, i) => ({
          path: `f${i}.ts`,
          action: "create" as const,
          mode: "100644" as const,
          content: "\u0001".repeat(200 * 1024),
        })),
      };
      const job = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            sent = true;
            return { files: 5 };
          },
        },
        run: implemented({ ok: true, changeSet: big }),
      });
      await job.done();
      expect(sent).toBe(false);
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "agent_error" });
    });

    it("fails without trying again when the API refuses the change set", async () => {
      let tries = 0;
      const job = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            tries += 1;
            throw new ApiRefusedError(413);
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await job.done();
      expect(tries).toBe(1);
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "agent_error" });
    });

    it("reports the time limit, not a success, when it passes while the change set is sent", async () => {
      const job = setup({
        limits: { timeLimitSeconds: 0.05 },
        api: {
          start: async () =>
            jobOf("implement_fix", {
              limits: { maxTurns: 3, maxCostUsd: 1, timeLimitSeconds: 0.05 },
            }),
          changeSet: async () => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            return { files: 1 };
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await job.done();
      expect(job.end()).toMatchObject({ outcome: "failed", reason: "time_limit" });
    });

    it("reports nothing when the lease is lost while the change set is sent", async () => {
      const job = setup({
        api: {
          start: async () => jobOf("implement_fix"),
          changeSet: async () => {
            throw new ApiConflictError("job_lease_lost");
          },
        },
        run: implemented({ ok: true, changeSet }),
      });
      await job.done();
      expect(job.end()).toBeUndefined();
    });
  });

  it("reports a review: stage, logs, findings, end", async () => {
    const job = setup({
      run: async function* () {
        yield {
          type: "source_checked",
          check: {
            ok: true,
            files: 4,
            notReviewed: [
              { path: "lib", reason: "submodule" },
              { path: 'odd"\nname', reason: "lfs_pointer" },
            ],
          },
        };
        yield { type: "log", source: "agent", text: "reading" };
        return { outcome: "completed", text: answer({ findings: [finding] }), usage };
      },
    });
    await job.done();
    expect(job.events[0]).toMatchObject({
      type: "stage_changed",
      payload: { stage: "security_review" },
    });
    expect(job.logs()).toEqual([
      expect.stringContaining(`Downloaded commit ${grant.commitSha}`),
      "All 4 files match GitHub's list.",
      'Not reviewed (submodules): "lib".',
      'Not reviewed (stored in Git LFS): "odd\\"\\nname".',
      "reading",
    ]);
    expect(job.events.at(-2)).toMatchObject({ type: "finding", payload: finding });
    expect(job.end()).toEqual({ outcome: "succeeded", usage });
  });

  it("gives the runner the source and limits, and never the token", async () => {
    const job = setup({});
    await job.done();
    expect(job.requests[0]).toMatchObject({ jobId: JOB, type: "security_review", source });
    expect(JSON.stringify([job.requests, job.events, job.logged])).not.toContain(grant.token);
  });

  it.each<[string, AgentResult, object]>([
    ["turn limit", { outcome: "turn_limit", usage }, { reason: "turn_limit", usage }],
    ["cost limit", { outcome: "cost_limit", usage }, { reason: "cost_limit", usage }],
    ["agent error", { outcome: "failed", detail: "why", usage }, { reason: "agent_error", usage }],
    [
      "invalid answer",
      { outcome: "completed", text: "no findings here", usage },
      { reason: "invalid_output", rawResult: "no findings here" },
    ],
    [
      "finding too large to send",
      {
        outcome: "completed",
        text: answer({
          findings: [
            {
              ...finding,
              file: "\u0001".repeat(1_024),
              exploitScenario: "\u0001".repeat(8_000),
              fix: "\u0001".repeat(8_000),
            },
          ],
        }),
        usage,
      },
      { reason: "invalid_output" },
    ],
    [
      "rejected source",
      {
        outcome: "source_rejected",
        check: {
          ok: false,
          missing: Array.from({ length: 12 }, (_, i) => `hidden/${i}.ts`),
          changed: ["a.ts"],
          unexpected: [],
        },
      },
      { reason: "source_error", usage: NO_USAGE },
    ],
  ])("fails on a %s, without findings", async (_name, result, expected) => {
    const job = setup({ run: returns(result) });
    await job.done();
    expect(job.end()).toMatchObject({ outcome: "failed", ...expected });
    expect(job.events.some(({ type }) => type === "finding")).toBe(false);
  });

  it.each<[string, Partial<JobUsage>, string]>([
    ["turns", { turns: 4 }, "turn_limit"],
    ["cost", { costUsd: 5.01 }, "cost_limit"],
  ])("fails a review that ended over its limit: %s", async (_name, over, reason) => {
    const text = answer({ findings: [finding] });
    const total = { ...usage, ...over };
    const job = setup({ run: returns({ outcome: "completed", text, usage: total }) });
    await job.done();
    expect(job.end()).toMatchObject({ outcome: "failed", reason, usage: total });
  });

  it("never accepts a review whose source wasn't checked", async () => {
    const job = setup({
      // eslint-disable-next-line require-yield
      run: async function* () {
        return { outcome: "completed", text: answer({ findings: [] }), usage };
      },
    });
    await job.done();
    expect(job.end()).toMatchObject({ outcome: "failed", reason: "sandbox_error" });
  });

  it("names everything that wasn't reviewed, over several lines", async () => {
    const notReviewed = Array.from({ length: 1_300 }, (_, i) => ({
      path: `lib/${i}`,
      reason: "submodule" as const,
    }));
    const job = setup({
      run: async function* () {
        yield { type: "source_checked", check: { ok: true, files: 1, notReviewed } };
        return { outcome: "completed", text: answer({ findings: [] }), usage };
      },
    });
    await job.done();
    const lines = job.logs().filter((text) => text.startsWith("Not reviewed"));
    expect(lines).toHaveLength(51);
    expect(lines.join()).toContain('"lib/1249"');
    expect(lines.at(-1)).toBe("Not reviewed (submodules): 50 more that are not listed here.");
  });

  it("doesn't keep what the agent said in memory", async () => {
    setFlagsFromString("--expose-gc");
    const collectGarbage = runInNewContext("gc") as () => void;
    const past: WeakRef<AgentEvent>[] = [];
    let alive = Infinity;
    const job = setup({
      run: async function* () {
        yield checked;
        for (let i = 0; i < 500; i += 1) {
          const event: AgentEvent = { type: "usage", usage };
          past.push(new WeakRef(event));
          yield event;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        collectGarbage();
        alive = past.filter((event) => event.deref() !== undefined).length;
        return { outcome: "completed", text: answer({ findings: [] }), usage };
      },
    });
    await job.done();
    expect(job.end()).toMatchObject({ outcome: "succeeded" });
    expect(alive).toBeLessThan(10);
  });

  it("names the first few files that don't match", async () => {
    const missing = Array.from({ length: 12 }, (_, i) => `hidden/${i}.ts`);
    const job = setup({
      run: returns({
        outcome: "source_rejected",
        check: { ok: false, missing, changed: ["a.ts"], unexpected: [] },
      }),
    });
    await job.done();
    expect(job.logs().at(-1)).toMatch(
      /Missing from the download: "hidden\/0\.ts", .*"hidden\/9\.ts" and 2 more\. Changed in the download: "a\.ts"\.$/,
    );
  });

  it("stops at the time limit and waits for the sandbox to be destroyed", async () => {
    let destroyed = false;
    const job = setup({
      limits: { timeLimitSeconds: 0.05 },
      run: async function* ({ signal }) {
        try {
          yield { type: "usage", usage: { ...usage, turns: 1 } };
          await untilAborted(signal);
          return { outcome: "completed", text: answer({ findings: [finding] }), usage };
        } finally {
          destroyed = true;
        }
      },
    });
    await job.done();
    expect(destroyed).toBe(true);
    expect(job.end()).toMatchObject({ reason: "time_limit", usage: { turns: 1 } });
  });

  it("reports the time limit even when the runner doesn't react", async () => {
    const job = setup({
      limits: { timeLimitSeconds: 0.03 },
      stopGraceMs: 20,
      // eslint-disable-next-line require-yield
      run: async function* () {
        await new Promise(() => undefined);
        return { outcome: "turn_limit", usage };
      },
    });
    await job.done();
    expect(job.end()).toMatchObject({ reason: "time_limit" });
    expect(job.logged.join()).toContain("the sandbox didn't stop in time");
  });

  it("stops past the turn limit, counting what the CLI doesn't", async () => {
    let turns = 0;
    const job = setup({
      run: async function* () {
        for (;;) {
          turns += 1;
          yield { type: "usage", usage: { ...usage, turns } };
        }
      },
    });
    await job.done();
    expect(job.end()).toMatchObject({ reason: "turn_limit", usage: { turns: 4 } });
    expect(turns).toBeLessThanOrEqual(5);
  });

  it("reports a worker that is stopped", async () => {
    const job = setup({
      run: async function* ({ signal }) {
        yield { type: "log", source: "agent", text: "reading" };
        await untilAborted(signal);
        throw new Error("killed");
      },
    });
    setTimeout(() => job.shutdown.abort(), 30);
    await job.done();
    expect(job.end()).toMatchObject({ reason: "sandbox_error" });
    expect(job.logs().at(-1)).toBe("The worker was stopped.");
  });

  it("doesn't start a job after the worker was told to stop", async () => {
    let started = false;
    const job = setup({
      api: {
        start: () => {
          started = true;
          return Promise.reject(new Error());
        },
      },
    });
    job.shutdown.abort();
    await job.done();
    expect(started).toBe(false);
  });

  it("stops the agent when the API gives the job up, and reports nothing more", async () => {
    let stopped = false;
    let calls = 0;
    const job = setup({
      api: {
        sendEvents: async () => {
          calls += 1;
          if (calls > 1) throw new ApiConflictError("job_lease_lost");
          return { lastSeq: 0, leaseExpiresAt: null };
        },
      },
      run: async function* ({ signal }) {
        yield { type: "log", source: "agent", text: "reading" };
        await untilAborted(signal);
        stopped = true;
        throw new Error("killed");
      },
    });
    await job.done();
    expect(stopped).toBe(true);
    expect(calls).toBe(2);
    expect(job.logged.join()).not.toContain("the sandbox failed");
  });

  it.each([new ApiConflictError("job_not_startable"), new ApiUnavailableError(503)])(
    "does nothing when the job doesn't start: %p",
    async (error) => {
      const job = setup({ api: { start: () => Promise.reject(error) } });
      await job.done();
      expect(job.requests).toEqual([]);
      expect(job.events).toEqual([]);
    },
  );

  it.each<[string, Options, string]>([
    [
      "no source token",
      { api: { sourceToken: () => Promise.reject(new ApiConflictError("source_unavailable")) } },
      "didn't give access",
    ],
    [
      "a failed download",
      { download: () => Promise.reject(new SourceError("GitHub refused")) },
      "GitHub refused",
    ],
  ])("fails with source_error on %s", async (_name, options, detail) => {
    const job = setup(options);
    await job.done();
    expect(job.end()).toMatchObject({ reason: "source_error" });
    expect(job.logs().at(-1)).toContain(detail);
    expect(job.requests).toEqual([]);
  });

  it("reports a broken sandbox without repeating its message", async () => {
    const job = setup({
      // eslint-disable-next-line require-yield
      run: async function* () {
        throw new Error("sandbox-canary");
      },
    });
    await job.done();
    expect(job.end()).toMatchObject({ reason: "sandbox_error" });
    expect(JSON.stringify([job.events, job.logged])).not.toContain("sandbox-canary");
  });
});
