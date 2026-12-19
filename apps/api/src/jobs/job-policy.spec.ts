import { FINISH_GRACE_MS, LEASE_MS, leaseEnd, startOfUtcDay } from "./job-policy";

describe("leaseEnd", () => {
  const startedAt = new Date("2030-01-01T00:00:00Z");
  const after = (ms: number) => new Date(startedAt.getTime() + ms);

  it("gives a full lease early in the job", () => {
    expect(leaseEnd(after(1_000), startedAt, 600)).toEqual(after(1_000 + LEASE_MS));
  });

  it("never goes past the time limit plus the grace period, however often it is renewed", () => {
    expect(leaseEnd(after(600_000), startedAt, 600)).toEqual(after(600_000 + FINISH_GRACE_MS));
    expect(leaseEnd(after(9_000_000), startedAt, 600)).toEqual(after(600_000 + FINISH_GRACE_MS));
  });
});

describe("startOfUtcDay", () => {
  it("is midnight UTC of the same UTC day", () => {
    expect(startOfUtcDay(new Date("2026-12-18T23:59:59.999Z")).toISOString()).toBe(
      "2026-12-18T00:00:00.000Z",
    );
    expect(startOfUtcDay(new Date("2026-12-18T00:00:00.000Z")).toISOString()).toBe(
      "2026-12-18T00:00:00.000Z",
    );
    // 01:30 in UTC+7 on the 19th is still the 18th in UTC.
    expect(startOfUtcDay(new Date("2026-12-19T01:30:00+07:00")).toISOString()).toBe(
      "2026-12-18T00:00:00.000Z",
    );
  });
});
