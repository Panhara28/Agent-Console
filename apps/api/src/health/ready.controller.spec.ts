import { ServiceUnavailableException } from "@nestjs/common";
import type Redis from "ioredis";
import type { PrismaService } from "../prisma/prisma.service";
import { passesWithin, ReadyController } from "./ready.controller";

function controller(db: () => Promise<unknown>, ping: () => Promise<unknown>): ReadyController {
  return new ReadyController(
    { $queryRaw: () => db() } as unknown as PrismaService,
    { ping } as unknown as Redis,
  );
}

const ok = () => Promise.resolve(1);
const fail = () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:3306 user=app"));

describe("ReadyController", () => {
  it("returns ok when MySQL and Redis both answer", async () => {
    await expect(controller(ok, ok).check()).resolves.toEqual({ status: "ok" });
  });

  it.each([
    ["MySQL", fail, ok],
    ["Redis", ok, fail],
  ])("returns 503 with no details when %s fails", async (_name, db, ping) => {
    const err = await controller(db, ping)
      .check()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getResponse()).toEqual({ status: "unavailable" });
  });
});

describe("ReadyController caching", () => {
  it("shares one check between concurrent and recent requests", async () => {
    const db = jest.fn(ok);
    const ping = jest.fn(ok);
    const ready = controller(db, ping);
    await Promise.all([ready.check(), ready.check(), ready.check()]);
    await ready.check();
    expect(db).toHaveBeenCalledTimes(1);
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("checks again once the cached result is older than a second", async () => {
    jest.useFakeTimers({ now: 0, doNotFake: ["setTimeout", "clearTimeout"] });
    try {
      const db = jest.fn(ok);
      const ready = controller(db, ok);
      await ready.check();
      jest.setSystemTime(1_001);
      await ready.check();
      expect(db).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("passesWithin", () => {
  it("returns false when the check is too slow", async () => {
    const slow = () => new Promise((resolve) => setTimeout(resolve, 200));
    await expect(passesWithin(slow, 10)).resolves.toBe(false);
  });
});
