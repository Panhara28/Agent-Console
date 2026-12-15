import { Prisma } from "../generated/prisma/client";
import {
  isDatabaseBusy,
  isLockWaitTimeout,
  isRetryableWriteConflict,
  isTransactionExpired,
  retryOnWriteConflict,
  type WriteConflictRetryOptions,
} from "./write-conflict";

function prismaError(code: string, meta?: Record<string, unknown>) {
  return new Prisma.PrismaClientKnownRequestError("conflict", {
    code,
    clientVersion: "test",
    ...(meta ? { meta } : {}),
  });
}

const deadlockInRawQuery = () =>
  prismaError("P2010", {
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: { originalCode: "1213", kind: "TransactionWriteConflict" },
    },
  });

describe("isRetryableWriteConflict", () => {
  it.each([
    ["P2034", prismaError("P2034"), true],
    ["P2010 with MySQL 1213", deadlockInRawQuery(), true],
    [
      "P2010 with a numeric 1213",
      prismaError("P2010", { driverAdapterError: { cause: { originalCode: 1213 } } }),
      true,
    ],
    [
      "P2010 with a lock wait timeout (1205)",
      prismaError("P2010", { driverAdapterError: { cause: { originalCode: "1205" } } }),
      false,
    ],
    ["P2010 without driver details", prismaError("P2010"), false],
    ["P2002 unique violation", prismaError("P2002"), false],
    ["a plain Error", new Error("1213"), false],
    ["a non-error", "P2034", false],
  ])("%s: %p", (_label, err, expected) => {
    expect(isRetryableWriteConflict(err)).toBe(expected);
  });
});

describe("retryOnWriteConflict", () => {
  const sleeps: number[] = [];
  const options: WriteConflictRetryOptions = {
    attempts: 3,
    maxJitterMs: 20,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  };

  beforeEach(() => {
    sleeps.length = 0;
  });

  it("returns the first result without waiting", async () => {
    const run = jest.fn().mockResolvedValue("ok");
    await expect(retryOnWriteConflict(run, options)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("retries a deadlock with growing jitter and returns the later result", async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(deadlockInRawQuery())
      .mockRejectedValueOnce(prismaError("P2034"))
      .mockResolvedValue("ok");
    await expect(retryOnWriteConflict(run, options)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([10, 20]); // random 0.5 * 20 ms * attempt
  });

  it("gives up after the bounded number of attempts and rethrows the last conflict", async () => {
    const last = prismaError("P2034");
    const run = jest
      .fn()
      .mockRejectedValueOnce(deadlockInRawQuery())
      .mockRejectedValueOnce(deadlockInRawQuery())
      .mockRejectedValueOnce(last);
    await expect(retryOnWriteConflict(run, options)).rejects.toBe(last);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does not retry other errors", async () => {
    const duplicate = prismaError("P2002");
    const run = jest.fn().mockRejectedValue(duplicate);
    await expect(retryOnWriteConflict(run, options)).rejects.toBe(duplicate);
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("uses real defaults: three tries at most", async () => {
    const run = jest.fn().mockRejectedValue(prismaError("P2034"));
    await expect(retryOnWriteConflict(run)).rejects.toMatchObject({ code: "P2034" });
    expect(run).toHaveBeenCalledTimes(3);
  });
});

/** Shapes measured against MySQL 8.4 with the MariaDB adapter (fix/lock-wait-timeout step 1). */
const lockWaitInRawQuery = () =>
  prismaError("P2010", {
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: { originalCode: "1205", kind: "mysql", code: 1205, state: "HY000" },
    },
  });
const lockWaitInModelQuery = () =>
  prismaError("P2039", {
    modelName: "User",
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: { originalCode: "1205", kind: "mysql", code: 1205, state: "HY000" },
    },
  });
const expiredTransaction = () =>
  prismaError("P2028", { operation: "query", timeout: 5000, timeTaken: 5003 });

describe("database busy errors", () => {
  it.each([
    ["1205 from a raw query (P2010)", lockWaitInRawQuery(), true, false],
    ["1205 from a model query (P2039)", lockWaitInModelQuery(), true, false],
    ["P2028 expired transaction", expiredTransaction(), false, true],
    ["P2028 without meta (no connection within maxWait)", prismaError("P2028"), false, true],
    ["deadlock in a raw query", deadlockInRawQuery(), false, false],
    ["P2002 unique violation", prismaError("P2002"), false, false],
    ["P2039 without driver details", prismaError("P2039"), false, false],
    ["a plain Error mentioning 1205", new Error("1205 P2028"), false, false],
  ])("%s", (_label, err, lockWait, expired) => {
    expect(isLockWaitTimeout(err)).toBe(lockWait);
    expect(isTransactionExpired(err)).toBe(expired);
  });

  it.each([
    ["lock wait (raw)", lockWaitInRawQuery(), true],
    ["lock wait (model)", lockWaitInModelQuery(), true],
    ["expired transaction", expiredTransaction(), true],
    ["deadlock still failing", deadlockInRawQuery(), true],
    ["P2034 write conflict still failing", prismaError("P2034"), true],
    ["P2002 unique violation", prismaError("P2002"), false],
    ["P2025 record not found", prismaError("P2025"), false],
    ["a plain Error", new Error("busy"), false],
  ])("isDatabaseBusy: %s", (_label, err, expected) => {
    expect(isDatabaseBusy(err)).toBe(expected);
  });

  it.each([
    ["lock wait (raw)", lockWaitInRawQuery],
    ["lock wait (model)", lockWaitInModelQuery],
    ["expired transaction", expiredTransaction],
  ])("retryOnWriteConflict never retries a %s", async (_label, make) => {
    const run = jest.fn().mockRejectedValue(make());
    await expect(
      retryOnWriteConflict(run, {
        attempts: 3,
        maxJitterMs: 0,
        sleep: async () => undefined,
        random: () => 0,
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
