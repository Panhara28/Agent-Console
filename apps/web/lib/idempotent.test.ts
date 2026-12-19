import { ApiError } from "@/lib/api";
import { sendWithRetry } from "@/lib/idempotent";

/** Fails with each error in turn, then succeeds. */
function failing(...errors: unknown[]) {
  const send = jest.fn(async () => {
    if (errors.length > 0) throw errors.shift();
    return "done";
  });
  const waits: number[] = [];
  const wait = async (seconds: number) => void waits.push(seconds);
  return { send, waits, run: () => sendWithRetry(send, wait) };
}

describe("sendWithRetry", () => {
  it("sends again after a dropped connection or a busy server, waiting as told", async () => {
    const test = failing(
      new TypeError("fetch failed"),
      new ApiError(409, "idempotency_in_flight", 60),
    );
    await expect(test.run()).resolves.toBe("done");
    expect(test.send).toHaveBeenCalledTimes(3);
    expect(test.waits).toEqual([1, 10]);
  });

  it("doesn't send again after a definite answer", async () => {
    const test = failing(new ApiError(409, "review_already_active"));
    await expect(test.run()).rejects.toMatchObject({ status: 409 });
    expect(test.send).toHaveBeenCalledTimes(1);
  });

  it("gives up after three attempts", async () => {
    const test = failing(new ApiError(503), new ApiError(503), new ApiError(503));
    await expect(test.run()).rejects.toMatchObject({ status: 503 });
    expect(test.send).toHaveBeenCalledTimes(3);
  });
});
