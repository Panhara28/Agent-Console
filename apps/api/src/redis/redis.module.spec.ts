import type Redis from "ioredis";
import { closeRedisClient, createRedisClient } from "./redis.module";

describe("Redis client", () => {
  it("doesn't connect until the first command", () => {
    const client = createRedisClient("redis://127.0.0.1:1");
    expect(client.status).toBe("wait");
    client.disconnect();
  });

  it("quits a connected client and disconnects one that never connected", async () => {
    const quit = jest.fn().mockResolvedValue("OK");
    const disconnect = jest.fn();
    await closeRedisClient({ status: "ready", quit, disconnect } as unknown as Redis);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(disconnect).not.toHaveBeenCalled();

    quit.mockClear();
    await closeRedisClient({ status: "wait", quit, disconnect } as unknown as Redis);
    expect(quit).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
