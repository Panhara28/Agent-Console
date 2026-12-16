import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type { SessionResolver } from "../access/session-resolver.service";
import { RunChanges } from "../jobs/run-changes.service";
import type { PrismaService } from "../prisma/prisma.service";
import { type RunStreamOptions, RunStreamService } from "./run-stream.service";
import type { RunsService } from "./runs.service";

/** What real sockets hide: their buffers take a lot before a client that doesn't read matters. */
class FakeResponse extends EventEmitter {
  readonly req = { socket: Object.assign(new EventEmitter(), { destroyed: false }) };
  destroyed = false;
  written = "";
  writeHead = () => this;
  constructor(
    private readonly takes: { drainMs?: number; end?: boolean } = {},
    private readonly onWrite: (text: string) => void = () => undefined,
  ) {
    super();
  }
  write(text: string): boolean {
    this.written += text;
    this.onWrite(text);
    if (this.takes.drainMs === undefined) return true;
    setTimeout(() => this.emit("drain"), this.takes.drainMs);
    return false;
  }
  end(callback: () => void): void {
    if (this.takes.end !== false) setImmediate(callback);
  }
  destroy(): void {
    this.destroyed = true;
  }
}

const run = {
  id: "0199b0c4-0000-7000-8000-000000000001",
  repositoryId: "repo",
  startedById: "user",
  type: "security_review",
  status: "succeeded",
  stage: "security_review",
  commitSha: null,
  costUsd: 0,
  failureReason: null,
  createdAt: "2026-12-16T00:00:00.000Z",
  startedAt: null,
  finishedAt: null,
};
const EVENTS = 20;
const events = Array.from({ length: EVENTS }, (_, i) => ({
  id: BigInt(i + 1),
  jobId: "job",
  type: "log",
  payload: { source: "agent", text: `log ${i + 1}` },
  createdAt: new Date(0),
}));

function setup({
  options = {},
  status = "succeeded",
  resolve = () => Promise.resolve({ userId: "user", mustChangePassword: false }),
}: {
  options?: Partial<RunStreamOptions>;
  status?: string;
  resolve?: () => Promise<object | null>;
} = {}) {
  const findMany = ({ where }: { where: { id: { gt: bigint } } }) =>
    Promise.resolve(events.filter(({ id }) => id > where.id.gt));
  const service = new RunStreamService(
    { jobEvent: { findMany } } as unknown as PrismaService,
    { resolve } as unknown as SessionResolver,
    { get: () => Promise.resolve({ ...run, status }) } as unknown as RunsService,
    new RunChanges(),
    {
      checkMs: 1_000,
      heartbeatMs: 1_000,
      stalledMs: 200,
      maxPerUser: 1,
      maxTotal: 10,
      ...options,
    },
  );
  const stream = (res: FakeResponse) =>
    service.stream(
      { runId: run.id, userId: "user", accessToken: "t", after: 0n, headersOnly: false },
      res as unknown as ServerResponse,
    );
  return { service, stream };
}
const logs = (res: FakeResponse) => res.written.split('"text":').length - 1;

describe("RunStreamService", () => {
  it("keeps the place of a client that doesn't take the end, and then cuts it off", async () => {
    const { stream } = setup();
    const res = new FakeResponse({ end: false });
    const first = stream(res);
    await new Promise((done) => setTimeout(done, 50));
    expect(logs(res)).toBe(EVENTS);
    await expect(stream(new FakeResponse())).rejects.toMatchObject({ status: 429 });
    await first;
    expect(res.destroyed).toBe(true);
    await stream(new FakeResponse());
  });

  it("doesn't wait long for such a client at a shutdown", async () => {
    const { service, stream } = setup({ options: { stalledMs: 60_000 } });
    const res = new FakeResponse({ end: false });
    const open = stream(res);
    await new Promise((done) => setTimeout(done, 50));
    await service.onModuleDestroy();
    await open;
    expect(res.destroyed).toBe(true);
    await expect(stream(new FakeResponse())).rejects.toMatchObject({ status: 503 });
  });

  it("looks at the session again while a slow client takes one batch", async () => {
    let revoked = false;
    const { stream } = setup({
      options: { checkMs: 40 },
      resolve: () => Promise.resolve(revoked ? null : { mustChangePassword: false }),
    });
    const res = new FakeResponse({ drainMs: 15 }, (text) => {
      revoked ||= text.includes('"log 1"');
    });
    await stream(res);
    expect(logs(res)).toBeGreaterThan(0);
    expect(logs(res)).toBeLessThan(EVENTS);
  });

  it("gets on, and repeats nothing, when every look at the session is slow", async () => {
    const { stream } = setup({
      options: { checkMs: 5 },
      resolve: () =>
        new Promise((done) => setTimeout(() => done({ mustChangePassword: false }), 15)),
    });
    const res = new FakeResponse();
    await stream(res);
    const ids = [...res.written.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ids).toEqual(events.map(({ id }) => Number(id)));
  });

  it("ends when the connection closes, also without a close event on the response", async () => {
    const { stream } = setup({ status: "running" });
    const res = new FakeResponse();
    const open = stream(res);
    await new Promise((done) => setTimeout(done, 50));
    res.req.socket.emit("close");
    await open;
    expect(res.req.socket.listenerCount("close")).toBe(0);
  });
});
