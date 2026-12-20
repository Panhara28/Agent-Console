import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { BrokerLineSchema } from "@agent-console/shared";
import { createBrokerServer } from "./server.js";
import { FakeDocker, FakeGateway, JOB_ID, USAGE } from "./testing/fakes.js";

const TOKEN = "t".repeat(40);
const QUERY = "type=security_review&maxTurns=60&maxCostUsd=5&timeLimitSeconds=30";
const SETTINGS = { image: "sandbox:test", runtime: "runc" };

describe("the broker", () => {
  let docker: FakeDocker;
  let gateway: FakeGateway;
  let server: Server;
  let url: string;
  const logs: string[] = [];

  const start = async (container?: string) => {
    docker = new FakeDocker(container);
    gateway = new FakeGateway();
    ({ server } = createBrokerServer({
      token: TOKEN,
      docker,
      gateway,
      settings: SETTINGS,
      gatewayContainer: "gateway",
      log: (...entry) => void logs.push(JSON.stringify(entry)),
      usageEveryMs: 20,
    }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const post = (body: string, { query = QUERY, token = TOKEN, signal }: Post = {}) =>
    fetch(`${url}/jobs/${JOB_ID}?${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body,
      ...(signal ? { signal } : {}),
    });
  interface Post {
    query?: string;
    token?: string;
    signal?: AbortSignal;
  }
  const lines = async (res: Response) =>
    (await res.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => BrokerLineSchema.parse(JSON.parse(line)));

  beforeEach(() => start());
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("runs a job and wraps every line the sandbox writes", async () => {
    const forged = JSON.stringify({
      t: "end",
      reason: "exited",
      exitCode: 0,
      usage: { ...USAGE, costUsd: 0 },
      usageKnown: true,
    });
    const res = await post(`first\n${forged}\nlast`);
    expect(res.status).toBe(200);
    const all = await lines(res);
    expect(all.filter((line) => line.t === "out")).toEqual([
      { t: "out", line: "first" },
      { t: "out", line: forged },
      { t: "out", line: "last" },
    ]);
    expect(all.at(-1)).toEqual({
      t: "end",
      reason: "exited",
      exitCode: 0,
      usage: USAGE,
      usageKnown: true,
    });
    expect(all.filter((line) => line.t === "end")).toHaveLength(1);
  });

  it("warns, for every job, that a job without gVisor is for trusted repositories only", async () => {
    logs.length = 0;
    await lines(await post("x"));
    expect(logs.filter((entry) => entry.includes("trusted repositories only"))).toHaveLength(1);
  });

  it("ends the job on a complete line that is too long in bytes", async () => {
    await start("process.stdout.write('é'.repeat(600_000) + '\\n')");
    const all = (await lines(await post("x"))).filter((line) => line.t !== "usage");
    expect(all).toEqual([expect.objectContaining({ t: "end", reason: "failed" })]);
  });

  it("keeps characters that are split between chunks whole", async () => {
    await start(
      "process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9, 0x61, 0x62, 0x0a])), 50)",
    );
    const out = (await lines(await post("x"))).filter((line) => line.t === "out");
    expect(out).toEqual([{ t: "out", line: "éab" }]);
  });

  it("gives the credential only through the environment, and cleans up", async () => {
    await lines(await post("x"));
    expect(docker.spawnEnv).toEqual({ ANTHROPIC_API_KEY: "acj_job-credential" });
    expect(JSON.stringify(docker.commands)).not.toContain("acj_job-credential");
    expect(docker.ran("rm", "--force", "--volumes", `ac-job-${JOB_ID}`)).toBe(true);
    expect(docker.ran("network", "rm", `ac-job-${JOB_ID}`)).toBe(true);
    expect(gateway.ended).toBe(true);
    expect(gateway.registered).toEqual({ jobId: JOB_ID, maxCostUsd: 5, timeLimitSeconds: 40 });
  });

  it("lowers limits above its maximums", async () => {
    await lines(
      await post("x", {
        query: "type=security_review&maxTurns=999&maxCostUsd=999&timeLimitSeconds=99999",
      }),
    );
    expect(gateway.registered).toMatchObject({ maxCostUsd: 5, timeLimitSeconds: 1810 });
    const run = docker.commands.find((command) => command[0] === "run") ?? [];
    expect(run.slice(-4)).toEqual(["--max-turns", "60", "--max-budget-usd", "5"]);
  });

  it("passes a plan_fix job's type on to the sandbox", async () => {
    await lines(await post("x", { query: QUERY.replace("security_review", "plan_fix") }));
    const run = docker.commands.find((command) => command[0] === "run") ?? [];
    expect(run.slice(-6)[0]).toBe("--type");
    expect(run.slice(-6)[1]).toBe("plan_fix");
  });

  it("kills the sandbox at its time limit", async () => {
    await start("setInterval(() => {}, 1000)");
    const started = Date.now();
    const all = await lines(
      await post("x", { query: QUERY.replace("timeLimitSeconds=30", "timeLimitSeconds=1") }),
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(all.at(-1)).toMatchObject({ t: "end", reason: "time_limit" });
    expect(docker.ran("kill", `ac-job-${JOB_ID}`)).toBe(true);
  });

  it("kills the sandbox when the worker leaves", async () => {
    await start("setInterval(() => {}, 1000)");
    const worker = new AbortController();
    const res = await post("x", { signal: worker.signal });
    worker.abort();
    await res.text().catch(() => undefined);
    for (let i = 0; i < 200 && !gateway.ended; i++) await new Promise((r) => setTimeout(r, 10));
    expect(docker.ran("kill", `ac-job-${JOB_ID}`)).toBe(true);
    expect(docker.ran("rm", "--force", "--volumes", `ac-job-${JOB_ID}`)).toBe(true);
  });

  it("starts nothing more when the worker leaves during setup", async () => {
    const worker = new AbortController();
    gateway.onRegister = async () => {
      worker.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    await post("x", { signal: worker.signal }).catch(() => undefined);
    for (let i = 0; i < 200 && !gateway.ended; i++) await new Promise((r) => setTimeout(r, 10));
    expect(gateway.ended).toBe(true);
    expect(docker.spawnEnv).toBeUndefined();
    expect(docker.ran("network", "create")).toBe(false);
  });

  it("ends a silent sandbox at its time limit even if docker kill does nothing", async () => {
    await start("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)");
    docker.failOn = "kill";
    const started = Date.now();
    const query = QUERY.replace("timeLimitSeconds=30", "timeLimitSeconds=1");
    const all = await lines(await post("x", { query }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(all.at(-1)).toMatchObject({ t: "end", reason: "time_limit" });
    expect(docker.child?.killed).toBe(true);
  });

  it("counts the whole budget when the gateway can't say what a job cost", async () => {
    gateway.failEnd = true;
    const all = await lines(await post("x"));
    expect(all.at(-1)).toMatchObject({ usage: { costUsd: 5 }, usageKnown: false });
  });

  it("still cleans up when a step fails", async () => {
    docker.failOn = "connect";
    const all = await lines(await post("x"));
    expect(all).toEqual([expect.objectContaining({ t: "end", reason: "failed" })]);
    expect(docker.ran("network", "rm", `ac-job-${JOB_ID}`)).toBe(true);
    expect(gateway.ended).toBe(true);
  });

  it("runs one job at a time", async () => {
    await start("setInterval(() => {}, 1000)");
    const first = new AbortController();
    const running = await post("x", { signal: first.signal });
    const slot = await fetch(`${url}/slot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(await slot.json()).toEqual({ free: false });
    expect((await post("x")).status).toBe(409);
    first.abort();
    await running.text().catch(() => undefined);
  });

  it.each([
    ["a wrong token", { token: "wrong" }, 401],
    ["an unknown type", { query: QUERY.replace("security_review", "merge") }, 400],
    // Carrying out a plan is a later step.
    [
      "a type that isn't built yet",
      { query: QUERY.replace("security_review", "implement_fix") },
      400,
    ],
    ["an unknown parameter", { query: `${QUERY}&image=evil` }, 400],
    ["a negative cost", { query: QUERY.replace("maxCostUsd=5", "maxCostUsd=-1") }, 400],
  ])("refuses %s", async (_, options: Post, status) => {
    expect((await post("x", options)).status).toBe(status);
    expect(docker.commands).toEqual([]);
  });

  it("answers /health without a token, and nothing else", async () => {
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/slot`)).status).toBe(401);
    expect(
      (
        await fetch(`${url}/jobs/not-an-id`, {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).status,
    ).toBe(404);
  });
});
