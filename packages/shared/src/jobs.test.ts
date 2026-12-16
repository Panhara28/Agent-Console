import {
  JobEventsRequestSchema,
  JobIdParamSchema,
  JobQueuePayloadSchema,
  MAX_JOB_EVENTS,
  MAX_RAW_RESULT_BYTES,
} from "./jobs";

const leaseId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const usage = { turns: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.01 };
const log = (seq: number, text = "x") => ({ seq, type: "log", payload: { source: "agent", text } });
const finding = {
  severity: "high",
  category: "injection",
  file: "a.ts",
  line: 1,
  title: "t",
  exploitScenario: "e",
  fix: "f",
};
const done = (seq: number) => ({
  seq,
  type: "job_finished",
  payload: { outcome: "succeeded", usage },
});
const accepts = (events: unknown[]) =>
  JobEventsRequestSchema.safeParse({ leaseId, events }).success;

describe("JobEventsRequestSchema", () => {
  it("accepts an empty batch, and consecutive events that end with job_finished", () => {
    expect(accepts([])).toBe(true);
    expect(accepts([log(4), { seq: 5, type: "finding", payload: finding }, done(6)])).toBe(true);
  });

  it.each([
    ["a gap", [log(1), log(3)]],
    ["a repeated number", [log(1), log(1)]],
    ["an event after job_finished", [done(1), log(2)]],
    ["an unknown type", [{ seq: 1, type: "approve", payload: {} }]],
    ["an unknown field", [{ ...log(1), admin: true }]],
    ["an unknown finding field", [{ seq: 1, type: "finding", payload: { ...finding, html: "" } }]],
    ["text MySQL's JSON type refuses", [log(1, "\ud800")]],
    ["too long a text", [log(1, "x".repeat(8_001))]],
    ["a failure without a reason", [{ ...done(1), payload: { outcome: "failed", usage } }]],
    [
      "a reason only the API may set",
      [{ ...done(1), payload: { outcome: "failed", reason: "lease_expired", usage } }],
    ],
  ])("refuses %s", (_name, events) => {
    expect(accepts(events)).toBe(false);
  });

  it("a job that used up its events can still report the end", () => {
    expect(accepts([log(MAX_JOB_EVENTS), done(MAX_JOB_EVENTS + 1)])).toBe(true);
    expect(accepts([log(MAX_JOB_EVENTS + 1)])).toBe(false);
    expect(accepts([done(MAX_JOB_EVENTS + 2)])).toBe(false);
  });

  it("limits the raw answer by its size in the request, not by its length", () => {
    const failed = (rawResult: string) => [
      { ...done(1), payload: { outcome: "failed", reason: "invalid_output", usage, rawResult } },
    ];
    const fits = MAX_RAW_RESULT_BYTES - 2;
    expect(accepts(failed("x".repeat(fits)))).toBe(true);
    expect(accepts(failed("\u6f22".repeat(Math.floor(fits / 3))))).toBe(true);
    expect(accepts(failed("\u6f22".repeat(Math.ceil(fits / 3) + 1)))).toBe(false);
    expect(accepts(failed("\n".repeat(fits / 2 + 1)))).toBe(false);
  });

  it("accepts text with emoji", () => {
    expect(accepts([log(1, "ok 👍")])).toBe(true);
  });
});

describe("JobQueuePayloadSchema", () => {
  it("holds a job id and nothing else", () => {
    expect(JobQueuePayloadSchema.safeParse({ jobId: leaseId }).success).toBe(true);
    expect(JobQueuePayloadSchema.safeParse({ jobId: leaseId, token: "x" }).success).toBe(false);
  });
});

describe("ids", () => {
  it("are lowercased, as they are stored", () => {
    expect(JobIdParamSchema.parse(leaseId.toUpperCase())).toBe(leaseId);
  });
});
