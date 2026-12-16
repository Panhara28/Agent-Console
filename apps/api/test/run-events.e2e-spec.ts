import { randomUUID } from "node:crypto";
import { type AddressInfo, connect } from "node:net";
import type { INestApplication } from "@nestjs/common";
import type { RunStreamMessage } from "@agent-console/shared";
import { hashToken } from "../src/common/tokens";
import { JobsService } from "../src/jobs/jobs.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { STREAM_BATCH } from "../src/runs/run-stream.service";
import { type EventStream, openStream, until } from "./event-stream";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, sendJson, signedInUser } from "./helpers";
import { finding, log, queuedJob, startedJob, succeeded, usage } from "./jobs";

const CHECK_MS = 100;
/** Long enough for several checks. */
const aWhile = () => new Promise((resolve) => setTimeout(resolve, 5 * CHECK_MS));

describe("GET /runs/:id/events (e2e)", () => {
  const github = new FakeGitHub("ghs_run-events");
  const streams: EventStream[] = [];
  let app: INestApplication;
  let prisma: PrismaService;
  let viewer: { userId: string; cookie: string };

  const listeningApp = async (runStream: Parameters<typeof createTestApp>[1] = {}) => {
    const created = await createTestApp([], { githubFetch: github.fetch, ...runStream });
    await created.listen(0, "127.0.0.1");
    return created;
  };
  const open = async (
    runId: string,
    { cookie = viewer.cookie, after, on = app }: Partial<OpenOptions> = {},
  ) => {
    const stream = await openStream(on, runId, {
      Cookie: cookie,
      ...(after === undefined ? {} : { "Last-Event-ID": after }),
    });
    streams.push(stream);
    return stream;
  };
  interface OpenOptions {
    cookie: string;
    after: string;
    on: INestApplication;
  }
  const report = (job: { jobId: string; leaseId: string }, events: object[]) =>
    asWorker(app, `/internal/jobs/${job.jobId}/events`, { leaseId: job.leaseId, events }).expect(
      200,
    );
  const texts = (stream: EventStream) =>
    stream.messages.flatMap(({ message }) =>
      message.type === "log" ? [message.payload.text] : [],
    );
  const last = (stream: EventStream): RunStreamMessage | undefined =>
    stream.messages.at(-1)?.message;
  /** Every stream ends without sending what is stored afterwards. */
  async function expectClosed(
    stream: EventStream,
    job: { jobId: string; leaseId: string },
    seq: number,
  ) {
    await until("the stream ends", stream.isEnded);
    await report(job, [log(seq, "after the end")]);
    await aWhile();
    expect(stream.raw()).not.toContain("after the end");
  }

  beforeAll(async () => {
    app = await listeningApp({ runStream: { checkMs: CHECK_MS, heartbeatMs: 2 * CHECK_MS } });
    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    viewer = await signedInUser(prisma, "viewer");
  });

  afterEach(() => {
    for (const stream of streams.splice(0)) stream.close();
    jest.restoreAllMocks();
  });

  afterAll(() => app.close());

  describe("what it sends", () => {
    it("shows a viewer the whole run, as it happens", async () => {
      const job = await queuedJob(app, github);
      const stream = await open(job.run.id);
      expect(stream.status).toBe(200);
      expect(stream.headers).toMatchObject({
        "content-type": "text/event-stream",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      });
      await until("the run arrives", () => stream.messages.length === 1);
      expect(stream.messages[0]).toEqual({
        sse: undefined,
        message: { type: "run", run: job.run },
      });

      const started = await asWorker(app, `/internal/jobs/${job.jobId}/start`).expect(200);
      const lease = { jobId: job.jobId, leaseId: (started.body as { leaseId: string }).leaseId };
      await until("it is running", () => {
        const message = last(stream);
        return message?.type === "run" && message.run.status === "running";
      });
      await report(lease, [
        { seq: 1, type: "stage_changed", payload: { stage: "security_review" } },
        log(2, "line one\n\ndata: forged\nid: 999"),
      ]);
      await until("the log arrives", () => texts(stream).length === 1);
      await report(lease, [finding(3), succeeded(4)]);
      await stream.ended;

      const types = stream.messages.map(({ message }) => message.type);
      expect(types).toEqual(["run", "run", "stage_changed", "log", "finding", "run"]);
      // A text can't break out of its message.
      expect(texts(stream)).toEqual(["line one\n\ndata: forged\nid: 999"]);
      expect(stream.messages[4]?.message).toMatchObject({ type: "finding", provisional: true });
      expect(last(stream)).toMatchObject({ run: { status: "succeeded", costUsd: usage.costUsd } });
      for (const { sse, message } of stream.messages) {
        expect(sse).toBe(message.type === "run" ? undefined : message.id);
      }
      expect(stream.raw()).toMatch(/^retry: \d+\n\n/);
    });

    it("says how the run really ended, not what the worker reported", async () => {
      const job = await startedJob(app, github);
      // More findings than a job may report turn the success into a failure.
      for (let from = 1; from <= 201; from += 50) {
        const length = Math.min(50, 202 - from);
        await report(
          job,
          Array.from({ length }, (_, i) => finding(from + i)),
        );
      }
      const stream = await open(job.run.id);
      await report(job, [succeeded(202)]);
      await stream.ended;
      expect(last(stream)).toMatchObject({
        run: { status: "failed", failureReason: "invalid_output" },
      });
      expect(stream.raw()).not.toContain("job_finished");
    });

    it("ends when the API ends the job, and never sends the raw answer", async () => {
      const lost = await startedJob(app, github);
      const stream = await open(lost.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      await app.get(JobsService).failIfDue(lost.jobId, "lease_expired", () => true, new Date());
      await stream.ended;
      expect(last(stream)).toMatchObject({ run: { failureReason: "lease_expired" } });

      const invalid = await startedJob(app, github);
      const payload = { outcome: "failed", reason: "invalid_output", usage, rawResult: "r4w" };
      await report(invalid, [{ seq: 1, type: "job_finished", payload }]);
      const second = await open(invalid.run.id);
      await second.ended;
      expect(last(second)).toMatchObject({ run: { failureReason: "invalid_output" } });
      expect(second.raw()).not.toContain("r4w");
    });

    it("sends a change at once, without waiting for the next check", async () => {
      const slow = await listeningApp({ runStream: { checkMs: 60_000 } });
      try {
        const job = await startedJob(slow, github);
        const stream = await open(job.run.id, { on: slow });
        await until("the run arrives", () => stream.messages.length > 0);
        const body = { leaseId: job.leaseId, events: [log(1)] };
        await asWorker(slow, `/internal/jobs/${job.jobId}/events`, body).expect(200);
        await until("the log arrives", () => texts(stream).length === 1);
      } finally {
        await slow.close();
      }
    });

    it("notices a change that wasn't signalled", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      await prisma.jobEvent.create({
        data: { runId: job.run.id, jobId: job.jobId, seq: 1, type: "log", payload: log(1).payload },
      });
      await until("the log arrives", () => texts(stream).length === 1);
    });

    it("sends a heartbeat while nothing happens", async () => {
      const { run } = await queuedJob(app, github);
      const stream = await open(run.id);
      await until("two heartbeats arrive", () => stream.raw().split("\n\n:").length > 2);
      expect(stream.messages).toHaveLength(1);
    });
  });

  describe("resuming", () => {
    it("continues after Last-Event-ID, without gaps or repeats", async () => {
      const job = await startedJob(app, github);
      const count = 2 * STREAM_BATCH;
      for (let from = 1; from <= count; from += STREAM_BATCH) {
        await report(
          job,
          Array.from({ length: STREAM_BATCH }, (_, i) => log(from + i, `log ${from + i}`)),
        );
      }
      const first = await open(job.run.id);
      await until("all logs arrive", () => texts(first).length === count);
      const cut = first.messages.filter(({ message }) => message.type === "log")[29];
      first.close();

      await report(job, [log(count + 1, `log ${count + 1}`), succeeded(count + 2)]);
      const resumed = await open(job.run.id, { after: cut?.sse });
      await resumed.ended;
      const expected = Array.from({ length: count + 1 - 30 }, (_, i) => `log ${31 + i}`);
      expect(texts(resumed)).toEqual(expected);
      expect(last(resumed)).toMatchObject({ type: "run", run: { status: "succeeded" } });

      // Nothing is left, but the end is said again.
      const again = await open(job.run.id, { after: resumed.messages.at(-2)?.sse });
      await again.ended;
      expect(again.messages.map(({ message }) => message.type)).toEqual(["run"]);
    });

    it("an id of another run shows none of that run", async () => {
      const other = await startedJob(app, github);
      await report(other, [log(1, "other run")]);
      const otherStream = await open(other.run.id);
      await until("its log arrives", () => texts(otherStream).length === 1);
      const job = await startedJob(app, github);
      await report(job, [log(1, "this run"), succeeded(2)]);
      const stream = await open(job.run.id, { after: otherStream.messages.at(-1)?.sse });
      await stream.ended;
      expect(texts(stream)).toEqual(["this run"]);
    });

    it.each(["abc", "-1", "1.5", "01", "9".repeat(19)])("refuses the id %s", async (after) => {
      const { run } = await queuedJob(app, github);
      expect((await open(run.id, { after })).status).toBe(400);
    });

    it("starts at the beginning for an empty id", async () => {
      const job = await startedJob(app, github);
      await report(job, [log(1), succeeded(2)]);
      const stream = await open(job.run.id, { after: "" });
      await stream.ended;
      expect(texts(stream)).toEqual(["hello"]);
    });
  });

  describe("who may watch", () => {
    it("needs a session, and a run that exists", async () => {
      const { run } = await queuedJob(app, github);
      expect((await openStream(app, run.id)).status).toBe(401);
      const revoked = await signedInUser(prisma, "admin", { revoked: true });
      expect((await open(run.id, { cookie: revoked.cookie })).status).toBe(401);
      const pending = await signedInUser(prisma, "admin", { mustChangePassword: true });
      expect((await open(run.id, { cookie: pending.cookie })).status).toBe(403);
      expect((await open(randomUUID())).status).toBe(404);
      expect((await open("not-a-uuid")).status).toBe(400);
    });

    it("ends when the user logs out", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      const other = await open(job.run.id, {
        cookie: (await signedInUser(prisma, "viewer")).cookie,
      });
      await until("the run arrives", () => stream.messages.length > 0);
      await postJson(app, "/auth/logout", {}, viewer.cookie).expect((res) => {
        expect(res.status).toBeLessThan(300);
      });
      await expectClosed(stream, job, 1);
      // Nobody else is affected.
      await until("the other viewer sees the log", () => texts(other).length === 1);
    });

    it("ends when an admin disables the user", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      const admin = await signedInUser(prisma, "admin");
      await postJson(app, `/users/${viewer.userId}/disable`, {}, admin.cookie).expect(200);
      await expectClosed(stream, job, 1);
    });

    it.each([
      ["expires", { accessExpiresAt: new Date(0) }],
      ["is replaced by a refresh", { accessTokenHash: hashToken(randomUUID()) }],
    ])("ends when the access token %s", async (_name, data) => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      await prisma.session.updateMany({ where: { userId: viewer.userId }, data });
      await expectClosed(stream, job, 1);
    });

    it("ends when the user has to change the password", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      await prisma.user.update({
        where: { id: viewer.userId },
        data: { mustChangePassword: true },
      });
      await expectClosed(stream, job, 1);
    });

    it("stays open when the role changes: every role may read runs", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      const admin = await signedInUser(prisma, "admin");
      const path = `/users/${viewer.userId}/role`;
      await sendJson(app, "patch", path, { role: "operator" }, admin.cookie).expect(200);
      await aWhile();
      await report(job, [log(1)]);
      await until("the log arrives", () => texts(stream).length === 1);
    });

    it("stops between batches of a long replay when the session is revoked", async () => {
      const job = await startedJob(app, github);
      for (let batch = 0; batch < 3; batch += 1) {
        await report(
          job,
          Array.from({ length: STREAM_BATCH }, (_, i) => log(batch * STREAM_BATCH + i + 1)),
        );
      }
      const read = prisma.jobEvent.findMany.bind(prisma.jobEvent);
      const reads = jest.spyOn(prisma.jobEvent, "findMany").mockImplementation(((
        args: Parameters<typeof read>[0],
      ) =>
        (async () => {
          const rows = await read(args);
          await prisma.session.updateMany({
            where: { userId: viewer.userId },
            data: { revokedAt: new Date() },
          });
          return rows;
        })()) as unknown as typeof prisma.jobEvent.findMany);
      const stream = await open(job.run.id);
      await stream.ended;
      expect(reads).toHaveBeenCalledTimes(1);
      expect(texts(stream)).toHaveLength(STREAM_BATCH);
    });
  });

  describe("limits", () => {
    it("caps the streams of one user, also when they race, and frees the place", async () => {
      const small = await listeningApp({
        runStream: { checkMs: CHECK_MS, maxPerUser: 2, maxTotal: 3 },
      });
      try {
        const { run } = await queuedJob(app, github);
        const same = await Promise.all([1, 2, 3].map(() => open(run.id, { on: small })));
        expect(same.map((stream) => stream.status).sort()).toEqual([200, 200, 429]);
        const refused = same.find((stream) => stream.status === 429);
        await refused?.ended;
        expect(refused?.raw()).toContain("too_many_streams");

        const others = [];
        for (let i = 0; i < 2; i += 1) {
          const { cookie } = await signedInUser(prisma, "viewer");
          others.push(await open(run.id, { on: small, cookie }));
        }
        expect(others.map((stream) => stream.status)).toEqual([200, 503]);

        same.find((stream) => stream.status === 200)?.close();
        let status = 0;
        for (let i = 0; i < 50 && status !== 200; i += 1) {
          status = (await open(run.id, { on: small })).status;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(status).toBe(200);
      } finally {
        await small.close();
      }
    });

    it("a refused request and HEAD keep no place", async () => {
      const small = await listeningApp({ runStream: { checkMs: CHECK_MS, maxPerUser: 1 } });
      try {
        const { run } = await queuedJob(app, github);
        expect((await open(randomUUID(), { on: small })).status).toBe(404);
        const head = await openStream(small, run.id, { Cookie: viewer.cookie }, "HEAD");
        expect(head.status).toBe(200);
        await head.ended;
        expect((await open(run.id, { on: small })).status).toBe(200);
      } finally {
        await small.close();
      }
    });

    it("frees every place of a connection that drops, also those of waiting requests", async () => {
      const small = await listeningApp({ runStream: { checkMs: CHECK_MS, maxPerUser: 3 } });
      try {
        const { run } = await queuedJob(app, github);
        const { port } = small.getHttpServer().address() as AddressInfo;
        const socket = connect(port, "127.0.0.1");
        // Three requests at once on one connection: the second and third answer has to wait.
        const one = `GET /runs/${run.id}/events HTTP/1.1\r\nHost: x\r\nCookie: ${viewer.cookie}\r\n\r\n`;
        socket.write(one.repeat(3));
        let status = 200;
        for (let i = 0; i < 100 && status !== 429; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          const probe = await open(run.id, { on: small });
          status = probe.status;
          probe.close();
        }
        expect(status).toBe(429);

        socket.destroy();
        const statuses = async () => {
          const three = await Promise.all([1, 2, 3].map(() => open(run.id, { on: small })));
          for (const stream of three) stream.close();
          return three.map((stream) => stream.status);
        };
        let free: number[] = [];
        for (let i = 0; i < 50 && free.join() !== "200,200,200"; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          free = await statuses();
        }
        expect(free).toEqual([200, 200, 200]);
      } finally {
        await small.close();
      }
    });

    it("cuts off a client that stops reading", async () => {
      const small = await listeningApp({
        runStream: { checkMs: CHECK_MS, stalledMs: 300, maxPerUser: 1 },
      });
      try {
        const job = await startedJob(app, github);
        // More than the socket buffers of both sides hold.
        const text = "x".repeat(8_000);
        await prisma.jobEvent.createMany({
          data: Array.from({ length: 2_500 }, (_, i) => ({
            runId: job.run.id,
            jobId: job.jobId,
            seq: i + 1,
            type: "log" as const,
            payload: log(i + 1, text).payload,
          })),
        });
        const stalled = await open(job.run.id, { on: small });
        stalled.pause();
        // Its place is free again once the server has given up on it.
        let status = 0;
        for (let i = 0; i < 100 && status !== 200; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          status = (await open(job.run.id, { on: small })).status;
        }
        expect(status).toBe(200);
      } finally {
        await small.close();
      }
    }, 20_000);

    it("a shutdown ends the streams and doesn't wait for them", async () => {
      const closing = await listeningApp();
      const { run } = await queuedJob(app, github);
      const stream = await open(run.id, { on: closing });
      await until("the run arrives", () => stream.messages.length > 0);
      const start = Date.now();
      await closing.close();
      await stream.ended;
      expect(Date.now() - start).toBeLessThan(2_000);
    });

    it("a database error ends the stream and logs no values", async () => {
      const job = await startedJob(app, github);
      const stream = await open(job.run.id);
      await until("the run arrives", () => stream.messages.length > 0);
      jest.spyOn(prisma.jobEvent, "findMany").mockRejectedValue(new Error("secret value"));
      await stream.ended;
      expect(stream.raw()).not.toContain("secret value");
      jest.restoreAllMocks();
      const again = await open(job.run.id);
      await until("it works again", () => again.messages.length > 0);
    });
  });
});
