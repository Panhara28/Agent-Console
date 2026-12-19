import { z } from "zod";
import { ApiError, createApiClient, inMemoryLock } from "@/lib/api";

const Schema = z.object({ ok: z.boolean() });

/** A fake API whose access token has expired until /auth/refresh is called. */
function fakeApi({ refreshWorks = true } = {}) {
  let fresh = false;
  const calls: string[] = [];
  const send = async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === "/auth/refresh") {
      fresh = refreshWorks;
      return new Response(null, { status: refreshWorks ? 204 : 401 });
    }
    return fresh ? Response.json({ ok: true }) : Response.json({}, { status: 401 });
  };
  const client = createApiClient({ baseUrl: "http://api.test", fetch: send, lock: inMemoryLock() });
  return { client, calls, refreshes: () => calls.filter((p) => p === "/auth/refresh").length };
}

describe("api client", () => {
  it("refreshes once when several requests find the token expired", async () => {
    const { client, refreshes } = fakeApi();
    const results = await Promise.all([client.get("/a", Schema), client.get("/b", Schema)]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(refreshes()).toBe(1);
  });

  it("reports the 401 when the session can't be refreshed", async () => {
    const { client } = fakeApi({ refreshWorks: false });
    await expect(client.get("/a", Schema)).rejects.toMatchObject({ status: 401 });
  });

  it("never refreshes for a failed login", async () => {
    const { client, calls } = fakeApi();
    await expect(client.post("/auth/login", {})).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual(["/auth/login"]);
  });

  it("keeps the error code and Retry-After", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async () =>
        Response.json({ code: "x" }, { status: 429, headers: { "Retry-After": "30" } }),
    });
    await expect(client.post("/auth/login")).rejects.toMatchObject({
      code: "x",
      retryAfterSeconds: 30,
    });
  });
});
