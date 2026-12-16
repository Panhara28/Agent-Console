import {
  type AgentFinding,
  type JobEvent,
  JobEventsRequestSchema,
  MAX_FINDINGS_PER_JOB,
  MAX_JOB_EVENTS,
  MAX_RAW_RESULT_BYTES,
} from "@agent-console/shared";
import { NO_USAGE } from "../agent/agent-runner.js";
import { cutToJsonBytes } from "../text.js";
import { ApiConflictError, ApiRefusedError, ApiUnavailableError } from "./api-client.js";
import { fitsInRequest, JobReporter, type ReporterTimes } from "./job-reporter.js";

const LEASE = "019b2c1e-0000-7000-8000-000000000002";
const finding: AgentFinding = {
  severity: "low",
  category: "c",
  file: "f",
  line: null,
  title: "t",
  exploitScenario: "",
  fix: "",
};
const succeeded = { outcome: "succeeded", usage: NO_USAGE } as const;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Keeps events as the API does: in order, each once, and only requests that it would accept. */
function setup(times: Partial<ReporterTimes> = {}) {
  const requests: JobEvent[][] = [];
  const stored: JobEvent[] = [];
  const state = { failWith: [] as (Error | undefined)[], lost: 0 };
  const reporter = new JobReporter({
    api: {
      sendEvents: async (_jobId, request) => {
        const body = JSON.stringify(request);
        expect(Buffer.byteLength(body)).toBeLessThanOrEqual(100 * 1024);
        const { events } = JobEventsRequestSchema.parse(JSON.parse(body));
        requests.push(events);
        const error = state.failWith.shift();
        // Every other time the API has stored the events before its answer got lost.
        if (!error || requests.length % 2 === 0) {
          for (const event of events) {
            if (event.seq <= stored.length) continue;
            expect(event.seq).toBe(stored.length + 1);
            stored.push(event);
          }
        }
        if (error) throw error;
        return { lastSeq: stored.length, leaseExpiresAt: null };
      },
    },
    jobId: "019b2c1e-0000-7000-8000-000000000001",
    leaseId: LEASE,
    log: () => undefined,
    onLost: () => void (state.lost += 1),
    times: { flushMs: 5, heartbeatMs: 1_000, retryMs: 2, maxRetryMs: 4, silenceMs: 500, ...times },
  });
  return { reporter, requests, stored, state };
}

describe("JobReporter", () => {
  it("collects events, then sends the rest at once when the job finishes", async () => {
    const { reporter, requests, stored } = setup({ flushMs: 60_000 });
    reporter.stage("security_review");
    reporter.log("agent", "hello");
    reporter.finding(finding);
    await expect(reporter.finish(succeeded)).resolves.toBe(true);
    expect(requests).toHaveLength(1);
    expect(stored.map(({ seq, type }) => `${seq} ${type}`)).toEqual([
      "1 stage_changed",
      "2 log",
      "3 finding",
      "4 job_finished",
    ]);
  });

  it("renews the lease while nothing happens", async () => {
    const { reporter, requests } = setup({ heartbeatMs: 10 });
    for (let i = 0; i < 200 && requests.length < 2; i += 1) await pause(20);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests.every((events) => events.length === 0)).toBe(true);
    await reporter.finish(succeeded);
  });

  it("repeats a request the API may not have seen, and stores nothing twice", async () => {
    const { reporter, stored, state } = setup();
    state.failWith = [1, 2, 3, 4].map(() => new ApiUnavailableError(503));
    reporter.log("agent", "one");
    await pause(10);
    reporter.log("agent", "two");
    await expect(reporter.finish(succeeded)).resolves.toBe(true);
    expect(stored.map(({ seq }) => seq)).toEqual([1, 2, 3]);
    expect(state.lost).toBe(0);
  });

  it.each([new ApiConflictError("job_lease_lost"), new ApiRefusedError(401)])(
    "gives up at once on %p",
    async (error) => {
      const { reporter, requests, state } = setup();
      state.failWith = [error];
      reporter.log("agent", "one");
      await pause(30);
      expect(state.lost).toBe(1);
      await expect(reporter.finish(succeeded)).resolves.toBe(false);
      expect(requests).toHaveLength(1);
    },
  );

  it("gives up when the API stays away for longer than the lease", async () => {
    const { reporter, state } = setup({ silenceMs: 30 });
    state.failWith = Array.from({ length: 1_000 }, () => new ApiUnavailableError());
    reporter.log("agent", "one");
    await expect(reporter.finish(succeeded)).resolves.toBe(false);
    expect(state.lost).toBe(1);
  });

  it("always has room for the findings and the end, however much the agent logs", async () => {
    const { reporter, stored } = setup({ flushMs: 0 });
    reporter.stage("security_review");
    for (let i = 0; i < MAX_JOB_EVENTS + 500; i += 1) {
      reporter.log("agent", `line ${i}`);
      if (i % 500 === 0) await pause(10);
    }
    reporter.log("worker", "the worker's own line");
    for (let i = 0; i < MAX_FINDINGS_PER_JOB; i += 1) reporter.finding(finding);
    await expect(reporter.finish(succeeded)).resolves.toBe(true);
    expect(stored.length).toBeLessThanOrEqual(MAX_JOB_EVENTS + 1);
    const texts = stored.flatMap((event) => (event.type === "log" ? [event.payload.text] : []));
    expect(texts.filter((text) => text.startsWith("There are too many"))).toHaveLength(1);
    expect(texts.at(-1)).toBe("the worker's own line");
    expect(stored.filter(({ type }) => type === "finding")).toHaveLength(MAX_FINDINGS_PER_JOB);
  });

  it("splits the largest events over requests that the API accepts", async () => {
    const { reporter, stored } = setup();
    for (let i = 0; i < 20; i += 1) reporter.log("agent", "\u0001".repeat(9_000));
    reporter.finding({ ...finding, exploitScenario: "ក".repeat(8_000), fix: "ក".repeat(8_000) });
    await expect(
      reporter.finish({
        outcome: "failed",
        reason: "invalid_output",
        usage: NO_USAGE,
        rawResult: cutToJsonBytes("\u0001".repeat(100_000), MAX_RAW_RESULT_BYTES),
      }),
    ).resolves.toBe(true);
    expect(stored).toHaveLength(22);
  });

  it("knows a finding that is too large to send", () => {
    const long = "\u0001".repeat(8_000);
    expect(fitsInRequest({ ...finding, exploitScenario: "ក".repeat(8_000) })).toBe(true);
    expect(
      fitsInRequest({
        ...finding,
        file: "\u0001".repeat(1_024),
        exploitScenario: long,
        fix: long,
      }),
    ).toBe(false);
  });
});
