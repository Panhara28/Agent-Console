import type { JobEvent, JobUsage, SourceTokenResponse } from "@agent-console/shared";
import {
  type AgentEvent,
  type AgentRequest,
  type AgentResult,
  type AgentRunner,
  NO_USAGE,
} from "../agent/agent-runner.js";
import { type Source, SourceError } from "../source/github-source.js";
import { type ApiClient, ApiConflictError, ApiUnavailableError } from "./api-client.js";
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
  severity: "high",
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
const returns = (result: AgentResult): Run =>
  // eslint-disable-next-line require-yield
  async function* () {
    return result;
  };

interface Options {
  run?: Run;
  limits?: object;
  api?: Partial<ApiClient>;
  download?: (grant: SourceTokenResponse, signal?: AbortSignal) => Promise<Source>;
  stopGraceMs?: number;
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
