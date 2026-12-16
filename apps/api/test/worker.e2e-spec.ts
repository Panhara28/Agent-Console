import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { inspect } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { type Finding, FindingPageSchema, RunSchema } from "@agent-console/shared";
import { Queue } from "bullmq";
import type Redis from "ioredis";
import request from "supertest";
import type { AgentRunner } from "../../worker/src/agent/agent-runner";
import { type FixtureFiles, gitFixture } from "../../worker/test/git-fixture";
import { readRecording, type Recording, replayRunner } from "../../worker/test/replay-runner";
import { JobConsumer } from "../../worker/src/jobs/job-consumer";
import { startWorker } from "../../worker/src/worker";
import { PrismaService } from "../src/prisma/prisma.service";
import { openStream } from "./event-stream";
import { FakeGitHub, json } from "./fake-github";
import {
  clearRedisPrefix,
  createTestApp,
  jobQueueNameOf,
  signedInUser,
  testConfig,
  testRedis,
} from "./helpers";
import { requestReview, storedRepository } from "./jobs";

const RECORDINGS = resolve(__dirname, "../../worker/test/fixtures");
const CODELOAD = "https://codeload.github.com/legacy.tar.gz?token=url-canary";
const FILES: FixtureFiles = {
  "src/db.js": "db.query(`select * from users where id = '${id}'`);\n",
  "src/server.js": "import './db.js';\n",
  "lib/vendored": { submodule: "1".repeat(40) },
};

/**
 * One review from the API call to the stored findings: the real API, MySQL, BullMQ and worker.
 * Only GitHub is a fake, and the agent's output is replayed (there is no sandbox before PR 3e).
 */
describe("security review: API, queue and worker (e2e)", () => {
  const github = new FakeGitHub("ghs_worker-e2e");
  const logged: string[] = [];
  /** Every call the worker made to GitHub, with the credential it sent. */
  const calls: { call: string; authorization: string | null }[] = [];
  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  let worker: { close: () => Promise<void> } | undefined;
  let source: Awaited<ReturnType<typeof gitFixture>>;

  /** GitHub as the worker sees it. The token must be one that the API was given. */
  const gitHubForWorker: typeof fetch = async (input, init) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    calls.push({ call: `${init?.method} ${url}`, authorization });
    if (url === CODELOAD) return new Response(new Uint8Array(source.tarball));
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    if (!token.startsWith("ghs_worker-e2e") || !github.credentials.has(token)) {
      return json(401, { message: "Bad credentials" });
    }
    if (url.endsWith(`/git/trees/${source.commitSha}?recursive=1`)) return json(200, source.tree);
    if (url.endsWith(`/tarball/${source.commitSha}`)) {
      return new Response(null, { status: 302, headers: { location: CODELOAD } });
    }
    return github.fetch(input, init);
  };

  const start = (runner: AgentRunner) => {
    const { WORKER_API_TOKEN: apiToken = "", REDIS_URL: redisUrl } = testConfig();
    const { port } = app.getHttpServer().address() as { port: number };
    return startWorker({
      config: { apiUrl: `http://127.0.0.1:${port}`, apiToken, redisUrl },
      runner,
      log: (...args) => void logged.push(inspect(args, { depth: 10 })),
      queueName: jobQueueNameOf(app),
      gitHubFetch: gitHubForWorker,
      reporterTimes: { flushMs: 20, heartbeatMs: 100 },
    });
  };
  const replay = (name: Recording) => replayRunner(() => readRecording(RECORDINGS, name));

  /** What an operator does: one API call. */
  async function requestRun(files: FixtureFiles = FILES) {
    source = await gitFixture(files);
    const repository = await storedRepository(app, github);
    // The default branch now points to the fixture's commit.
    github.add({ ...repository, headSha: source.commitSha });
    const { cookie } = await signedInUser(prisma, "operator");
    const res = await requestReview(app, repository.dbId, cookie).expect(202);
    const { id: runId } = RunSchema.parse(res.body);
    const { id: jobId } = await prisma.job.findFirstOrThrow({ where: { runId } });
    return { runId, jobId, cookie };
  }
  async function finished(runId: string, cookie: string) {
    for (let i = 0; i < 200; i += 1) {
      const res = await request(app.getHttpServer())
        .get(`/runs/${runId}`)
        .set("Cookie", cookie)
        .expect(200);
      const run = RunSchema.parse(res.body);
      if (run.status === "succeeded" || run.status === "failed") return run;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`the run didn't finish:\n${logged.join("\n")}`);
  }
  async function findings(runId: string, cookie: string): Promise<Finding[]> {
    const res = await request(app.getHttpServer())
      .get(`/runs/${runId}/findings`)
      .set("Cookie", cookie)
      .expect(200);
    return FindingPageSchema.parse(res.body).items;
  }
  const logTexts = async (jobId: string) =>
    (
      await prisma.jobEvent.findMany({ where: { jobId, type: "log" }, orderBy: { seq: "asc" } })
    ).map((event) => (event.payload as { text: string }).text);

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    await app.listen(0, "127.0.0.1");
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  beforeEach(() => {
    calls.length = 0;
    logged.length = 0;
    github.revoked.length = 0;
  });

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });

  afterAll(async () => {
    await clearRedisPrefix(redis, `bull:${jobQueueNameOf(app)}:`);
    await redis.quit();
    await app.close();
  });

  it("stores the validated findings of a review", async () => {
    worker = start(replay("review-success"));
    const { runId, jobId, cookie } = await requestRun();
    expect(await finished(runId, cookie)).toMatchObject({
      status: "succeeded",
      stage: "security_review",
      commitSha: source.commitSha,
      costUsd: 0.0873,
      failureReason: null,
    });
    expect(await findings(runId, cookie)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: "high",
          file: "src/db.js",
          line: 4,
          status: "open",
          exploitScenario: expect.stringContaining("<img src=x onerror=alert(1)>"),
        }),
        expect.objectContaining({ severity: "low", file: "src/server.js", line: null }),
      ]),
    );
    expect(await logTexts(jobId)).toEqual(
      expect.arrayContaining([
        "All 2 files match GitHub's list.",
        'Not reviewed (submodules): "lib/vendored".',
        "I'll start with the entry point.",
      ]),
    );
    expect(await prisma.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      status: "succeeded",
      turns: 5,
      rawResult: null,
    });
  });

  it("shows a viewer the review live", async () => {
    const { runId, jobId, cookie } = await requestRun();
    const stream = await openStream(app, runId, { Cookie: cookie });
    worker = start(replay("review-success"));
    await stream.ended;
    const messages = stream.messages.map(({ message }) => message);
    expect(messages[0]).toMatchObject({ type: "run", run: { status: "queued" } });
    expect(messages.at(-1)).toMatchObject({ type: "run", run: { status: "succeeded" } });
    expect(
      messages.flatMap((message) => (message.type === "log" ? [message.payload.text] : [])),
    ).toEqual(await logTexts(jobId));
    expect(messages.filter((message) => message.type === "finding")).toHaveLength(
      (await findings(runId, cookie)).length,
    );
  });

  it("never shows a viewer an answer that was refused", async () => {
    const { runId, jobId, cookie } = await requestRun();
    const stream = await openStream(app, runId, { Cookie: cookie });
    worker = start(replay("review-no-json"));
    await stream.ended;
    const { rawResult } = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(rawResult).toContain("The code looks fine to me");
    expect(stream.raw()).toContain("I'll start with the entry point.");
    expect(stream.raw()).not.toContain("The code looks fine to me");
  });

  it("uses one token for this job, not for the download itself, and gives it back", async () => {
    worker = start(replay("review-success"));
    const { runId, cookie } = await requestRun();
    await finished(runId, cookie);
    const [token, ...others] = new Set(calls.map((call) => call.authorization).filter(Boolean));
    expect(others).toEqual([]);
    expect(calls.map(({ call, authorization }) => [call.split("?")[0], authorization])).toEqual([
      [expect.stringMatching(/^GET https:\/\/api\.github\.com\/.*\/git\/trees\//), token],
      [expect.stringMatching(/^GET https:\/\/api\.github\.com\/.*\/tarball\//), token],
      ["GET https://codeload.github.com/legacy.tar.gz", null],
      ["DELETE https://api.github.com/installation/token", token],
    ]);
    expect(github.revoked).toEqual([token?.replace("Bearer ", "")]);

    const events = await prisma.jobEvent.findMany({ where: { runId } });
    const inRedis: string[] = [];
    for (const key of await redis.keys(`bull:${jobQueueNameOf(app)}:*`)) {
      inRedis.push(key, inspect(await redis.dump(key)));
      if ((await redis.type(key)) === "stream") {
        inRedis.push(inspect(await redis.xrange(key, "-", "+"), { depth: 10 }));
      }
    }
    const everything = inspect([events, inRedis, logged], { depth: 10 });
    expect(everything).not.toContain("ghs_worker-e2e");
    expect(everything).not.toContain("url-canary");
    expect(everything).not.toContain("repo-content-canary");
    expect(everything).not.toContain(testConfig().WORKER_API_TOKEN);
  });

  it("fails a repository that hides a file from its tarball", async () => {
    worker = start(replay("review-success"));
    const { runId, jobId, cookie } = await requestRun({
      ...FILES,
      ".gitattributes": "src/backdoor.js export-ignore\n",
      "src/backdoor.js": "evil();\n",
    });
    expect(await finished(runId, cookie)).toMatchObject({
      status: "failed",
      failureReason: "source_error",
    });
    expect((await logTexts(jobId)).at(-1)).toContain(
      'Missing from the download: "src/backdoor.js".',
    );
    expect(await findings(runId, cookie)).toEqual([]);
  });

  it.each<[Recording, object, string | null]>([
    ["review-no-json", { failureReason: "invalid_output" }, "The code looks fine to me. ខ្ញុំ"],
    ["review-max-turns", { failureReason: "turn_limit" }, null],
    ["review-max-budget", { failureReason: "cost_limit", costUsd: 5.02 }, null],
    ["review-api-error", { failureReason: "agent_error" }, null],
  ])("fails the job on %s, without findings", async (name, expected, rawResult) => {
    worker = start(replay(name));
    const { runId, jobId, cookie } = await requestRun();
    expect(await finished(runId, cookie)).toMatchObject({ status: "failed", ...expected });
    expect(await findings(runId, cookie)).toEqual([]);
    const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(job.rawResult).toBe(rawResult);
  });

  it("ends a job at its time limit", async () => {
    let stopped = false;
    const { runId, jobId, cookie } = await requestRun();
    await prisma.job.update({ where: { id: jobId }, data: { timeLimitSeconds: 1 } });
    worker = start({
      run: async function* ({ signal }) {
        yield { type: "log", source: "agent", text: "thinking" };
        await new Promise((done) => signal.addEventListener("abort", done));
        stopped = true;
        throw new Error("killed");
      },
    });
    expect(await finished(runId, cookie)).toMatchObject({ failureReason: "time_limit" });
    expect(stopped).toBe(true);
  });

  it("reports the current job as failed when the worker is stopped", async () => {
    const { runId, cookie } = await requestRun();
    let running: () => void = () => undefined;
    const isRunning = new Promise<void>((done) => (running = done));
    const stopping = start({
      // eslint-disable-next-line require-yield
      run: async function* ({ signal }) {
        running();
        await new Promise((done) => signal.addEventListener("abort", done));
        throw new Error("killed");
      },
    });
    await isRunning;
    await stopping.close();
    expect(await finished(runId, cookie)).toMatchObject({ failureReason: "sandbox_error" });
  });

  it("runs a job once, even with two workers and a duplicate queue entry", async () => {
    let runs = 0;
    const runner = replay("review-success");
    const counting: AgentRunner = {
      run: (job) => {
        runs += 1;
        return runner.run(job);
      },
    };
    const second = start(counting);
    worker = start(counting);
    const { runId, jobId, cookie } = await requestRun();
    const connection = testRedis();
    const queue = new Queue(jobQueueNameOf(app), { connection });
    queue.on("error", () => undefined);
    await queue.add("run", { jobId }, { jobId: "duplicate", removeOnComplete: true });
    await queue.add("run", { jobId: "not-a-job" }, { jobId: "junk", removeOnComplete: true });
    expect(await finished(runId, cookie)).toMatchObject({ status: "succeeded" });
    for (let i = 0; i < 100; i += 1) {
      const { waiting = 0, active = 0 } = await queue.getJobCounts("waiting", "active");
      if (waiting + active === 0) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    await second.close();
    await queue.close();
    connection.disconnect();
    expect(runs).toBe(1);
    expect(logged.join()).toContain("job_not_startable");
    expect(logged.join()).toContain("ignored a queue entry that isn't a job");
  });

  it("runs one job at a time", async () => {
    const queueName = `${jobQueueNameOf(app)}-limit`;
    const redisUrl = testConfig().REDIS_URL;
    const connection = testRedis();
    connection.options.maxRetriesPerRequest = null;
    const queue = new Queue(queueName, { connection });
    let running = 0;
    let most = 0;
    let done = 0;
    const consumer = new JobConsumer({
      redisUrl,
      queueName,
      log: () => undefined,
      handle: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 100));
        running -= 1;
        done += 1;
      },
    });
    try {
      await queue.addBulk([1, 2, 3].map(() => ({ name: "job", data: { jobId: randomUUID() } })));
      for (let i = 0; i < 100 && done < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect({ done, most }).toEqual({ done: 3, most: 1 });
    } finally {
      await consumer.close();
      await queue.close();
      connection.disconnect();
      await clearRedisPrefix(redis, `bull:${queueName}:`);
    }
  });
});
