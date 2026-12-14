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

describe("passesWithin", () => {
  it("returns false when the check is too slow", async () => {
    const slow = () => new Promise((resolve) => setTimeout(resolve, 200));
    await expect(passesWithin(slow, 10)).resolves.toBe(false);
  });
});
