import { ApiError } from "@/lib/api";
import { createSseParser, followRun } from "@/lib/run-stream";

const run = {
  id: "r1",
  repositoryId: "p1",
  repository: { owner: "o", name: "n" },
  startedById: "u1",
  type: "security_review",
  findingId: null,
  status: "running",
  stage: "security_review",
  commitSha: null,
  costUsd: 0,
  failureReason: null,
  createdAt: "2026-12-19T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
};
const log = (id: string) =>
  `id: ${id}\ndata: ${JSON.stringify({
    id,
    jobId: "j1",
    createdAt: run.createdAt,
    type: "log",
    payload: { source: "agent", text: `line ${id}` },
  })}\n\n`;
const state = (status: string) =>
  `data: ${JSON.stringify({ type: "run", run: { ...run, status } })}\n\n`;

const streamOf = (...chunks: string[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
  );

describe("createSseParser", () => {
  it("joins messages split across chunks and skips what isn't one", () => {
    const parse = createSseParser();
    const text = `retry: 3000\n\n:\n\ndata: not json\n\n${log("1")}`;
    expect(parse(text.slice(0, 50))).toEqual([]);
    expect(parse(text.slice(50)).map((message) => message.type)).toEqual(["log"]);
  });
});

describe("followRun", () => {
  const follow = (open: jest.Mock) => {
    const seen: string[] = [];
    return {
      seen,
      done: followRun({
        open,
        onMessages: (messages) =>
          seen.push(...messages.map((m) => (m.type === "run" ? m.run.status : m.type))),
        onConnection: () => undefined,
        signal: new AbortController().signal,
        wait: async () => undefined,
      }),
    };
  };

  it("resumes after the last event, and stops once the run has finished", async () => {
    const open = jest
      .fn()
      .mockResolvedValueOnce(streamOf(state("running"), log("7")))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(streamOf(log("8"), state("succeeded")));
    const test = follow(open);
    await test.done;
    expect(test.seen).toEqual(["running", "log", "log", "succeeded"]);
    expect(open.mock.calls.map(([id]) => id)).toEqual([undefined, "7", "7"]);
  });

  it("waits longer while nothing new arrives", async () => {
    const stop = new AbortController();
    const waits: number[] = [];
    await followRun({
      open: async () => streamOf(state("running")),
      onMessages: () => undefined,
      onConnection: () => undefined,
      signal: stop.signal,
      random: () => 0,
      wait: async (ms) => {
        if (waits.push(ms) === 3) stop.abort();
      },
    });
    expect(waits).toEqual([3000, 6000, 9000]);
  });

  it("gives up when trying again can't help", async () => {
    const open = jest.fn().mockRejectedValue(new ApiError(404));
    await expect(follow(open).done).rejects.toMatchObject({ status: 404 });
    expect(open).toHaveBeenCalledTimes(1);
  });
});
