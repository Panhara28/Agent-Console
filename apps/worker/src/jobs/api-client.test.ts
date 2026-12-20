import { inspect } from "node:util";
import type { Fetch } from "../http.js";
import { ApiClient, ApiConflictError, ApiRefusedError, ApiUnavailableError } from "./api-client.js";

const TOKEN = "unit-test-canary-token-0123456789abc";
const JOB = "019b2c1e-0000-7000-8000-000000000001";
const LEASE = "019b2c1e-0000-7000-8000-000000000002";

function client(answer: Fetch) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetch: Fetch = (input, init) => {
    calls.push({ url: String(input), init });
    return answer(input, init);
  };
  return {
    calls,
    api: new ApiClient({ baseUrl: "http://api:4000", token: TOKEN, fetch, timeoutMs: 50 }),
  };
}
const answers =
  (status: number, body: unknown): Fetch =>
  () =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
const send = (api: ApiClient) => api.sendEvents(JOB, { leaseId: LEASE, events: [] });

describe("ApiClient", () => {
  it("sends the token and never follows a redirect", async () => {
    const { api, calls } = client(answers(200, { lastSeq: 0, leaseExpiresAt: null }));
    await expect(send(api)).resolves.toEqual({ lastSeq: 0, leaseExpiresAt: null });
    expect(calls[0]?.url).toBe(`http://api:4000/internal/jobs/${JOB}/events`);
    expect(calls[0]?.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
  });

  it("sends a change set to its own route, with the lease, and reads the count", async () => {
    const { api, calls } = client(answers(200, { files: 1 }));
    const changeSet = {
      summary: "s",
      files: [{ path: "a.ts", action: "modify" as const, mode: "100644" as const, content: "x" }],
    };
    await expect(api.changeSet(JOB, LEASE, changeSet)).resolves.toEqual({ files: 1 });
    expect(calls[0]?.url).toBe(`http://api:4000/internal/jobs/${JOB}/change-set`);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ leaseId: LEASE, changeSet });
  });

  it("names a conflict", async () => {
    const { api } = client(answers(409, { code: "job_lease_lost", message: "x" }));
    await expect(send(api)).rejects.toEqual(new ApiConflictError("job_lease_lost"));
  });

  it.each([
    [400, { code: "job_lease_lost" }],
    [401, {}],
    [404, {}],
    [409, { code: "something_else" }],
    [200, { lastSeq: "1" }],
    [204, null],
  ])("treats %i %j as refused", async (status, body) => {
    const { api } = client(() =>
      Promise.resolve(new Response(status === 204 ? null : JSON.stringify(body), { status })),
    );
    await expect(send(api)).rejects.toBeInstanceOf(ApiRefusedError);
  });

  it.each([429, 500, 503])("treats %i as unavailable", async (status) => {
    const { api } = client(answers(status, {}));
    await expect(send(api)).rejects.toEqual(new ApiUnavailableError(status));
  });

  it("gives up on an API that doesn't answer, and on an endless answer", async () => {
    const silent = client(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    await expect(send(silent.api)).rejects.toBeInstanceOf(ApiUnavailableError);
    const endless = client(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(65_536)) }),
        ),
      ),
    );
    await expect(send(endless.api)).rejects.toBeInstanceOf(ApiUnavailableError);
  });

  it("never puts the token in an error", async () => {
    const { api } = client((_input, init) => Promise.reject(new Error(inspect(init))));
    const error: unknown = await send(api).catch((err: unknown) => err);
    expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(TOKEN);
  });
});
