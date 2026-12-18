import { GatewayJob, JobRegistry } from "./jobs.js";
import { MAX_ACTIVE_JOBS, MAX_JOB_PARALLEL_REQUESTS, MAX_JOB_REQUESTS } from "./policy.js";
import { JOB_ID } from "./test-support.js";

const { jest } = import.meta;
const DOLLAR = 1_000_000;
const tokens = { input: 10, cacheWrite: 20, cacheRead: 30, output: 5 };
const job = { jobId: JOB_ID, maxCostUsd: 5, timeLimitSeconds: 1800 };

describe("GatewayJob", () => {
  it("never reserves more than the budget, also for requests in parallel", () => {
    const gatewayJob = new GatewayJob(5 * DOLLAR);
    const first = gatewayJob.reserve(3 * DOLLAR);
    expect(first).not.toBeNull();
    expect(gatewayJob.reserve(3 * DOLLAR)).toBeNull();
    first?.settle({ micros: DOLLAR, tokens });
    expect(gatewayJob.reserve(4 * DOLLAR)).not.toBeNull();
    expect(gatewayJob.reserve(1)).toBeNull();
    expect(gatewayJob.usage()).toEqual({ turns: 2, inputTokens: 60, outputTokens: 5, costUsd: 5 });
  });

  it("counts the whole reservation when the cost is unknown, and settles once", () => {
    const gatewayJob = new GatewayJob(5 * DOLLAR);
    const reservation = gatewayJob.reserve(2 * DOLLAR);
    reservation?.settle();
    reservation?.settle({ micros: 0, tokens });
    expect(gatewayJob.usage().costUsd).toBe(2);
  });

  it("limits requests in total and in parallel", () => {
    const gatewayJob = new GatewayJob(5 * DOLLAR);
    for (let i = 0; i < MAX_JOB_PARALLEL_REQUESTS; i++) expect(gatewayJob.enter()).toBeNull();
    expect(gatewayJob.enter()).toBe("parallel_limit");
    gatewayJob.leave();
    for (let i = MAX_JOB_PARALLEL_REQUESTS; i < MAX_JOB_REQUESTS; i++) {
      expect(gatewayJob.enter()).toBeNull();
      gatewayJob.leave();
    }
    expect(gatewayJob.enter()).toBe("request_limit");
  });

  it("stops at the token limit", () => {
    const gatewayJob = new GatewayJob(5 * DOLLAR);
    gatewayJob.reserve(1)?.settle({ micros: 1, tokens: { ...tokens, cacheRead: 20_000_000 } });
    expect(gatewayJob.enter()).toBe("token_limit");
  });

  it("aborts running requests at the end, and keeps their reservation", () => {
    const gatewayJob = new GatewayJob(5 * DOLLAR);
    const reservation = gatewayJob.reserve(DOLLAR);
    const usage = gatewayJob.end();
    expect(gatewayJob.signal.aborted).toBe(true);
    reservation?.settle({ micros: 1, tokens });
    expect(usage.costUsd).toBe(1);
    expect(gatewayJob.end()).toEqual(usage);
    expect(gatewayJob.enter()).toBe("ended");
    expect(gatewayJob.reserve(1)).toBeNull();
  });
});

describe("JobRegistry", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("lowers a budget above the maximum", () => {
    const registry = new JobRegistry();
    const credential = registry.register({ ...job, maxCostUsd: 1_000 });
    const found = registry.find(credential ?? undefined);
    expect(found?.reserve(5 * DOLLAR + 1)).toBeNull();
    expect(found?.reserve(5 * DOLLAR)).not.toBeNull();
  });

  it("ends a job at its time limit, at most the maximum, and forgets it later", () => {
    const registry = new JobRegistry();
    const credential = registry.register({ ...job, timeLimitSeconds: 1e6 }) ?? undefined;
    const found = registry.find(credential);
    jest.advanceTimersByTime((30 * 60 + 119) * 1000);
    expect(registry.find(credential)).toBe(found);
    jest.advanceTimersByTime(1_000);
    expect(registry.find(credential)).toBeUndefined();
    expect(found?.signal.aborted).toBe(true);
    expect(registry.usage(JOB_ID)).not.toBeNull();
    jest.advanceTimersByTime(60 * 60_000);
    expect(registry.usage(JOB_ID)).toBeNull();
  });

  it("doesn't register a job twice, even after its end", () => {
    const registry = new JobRegistry();
    expect(registry.register(job)).toMatch(/^acj_[\w-]{43}$/);
    expect(registry.register(job)).toBeNull();
    registry.end(JOB_ID);
    expect(registry.register(job)).toBeNull();
  });

  it("limits the active jobs", () => {
    const registry = new JobRegistry();
    for (let i = 0; i < MAX_ACTIVE_JOBS; i++) {
      expect(registry.register({ ...job, jobId: `job-${i}` })).not.toBeNull();
    }
    expect(registry.register(job)).toBeNull();
    registry.end("job-0");
    expect(registry.register(job)).not.toBeNull();
  });
});
