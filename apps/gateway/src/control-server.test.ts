import { mkdtempSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlServer } from "./control-server.js";
import { JobRegistry } from "./jobs.js";
import { createProxyServer } from "./proxy-server.js";
import { API_KEY, close, JOB_ID, listen } from "./test-support.js";

const TOKEN = "c".repeat(40);
const job = { jobId: JOB_ID, maxCostUsd: 5, timeLimitSeconds: 60 };

describe("the control API", () => {
  const folder = mkdtempSync(join(tmpdir(), "gw-"));
  const socketPath = join(folder, "control.sock");
  const logs: string[] = [];
  const registry = new JobRegistry();
  const log = (...entry: unknown[]) => void logs.push(JSON.stringify(entry));
  let server: Server;

  const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const headers = { authorization: `Bearer ${token}` };
      const req = request({ socketPath, method, path, headers }, (res) => {
        let text = "";
        res.on("data", (chunk: Buffer) => (text += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });

  beforeAll(async () => {
    server = createControlServer({ registry, token: TOKEN, log });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  });
  afterAll(async () => {
    registry.endAll();
    await close(server);
    rmSync(folder, { recursive: true });
  });

  it("registers a job, reports its usage and ends it", async () => {
    const registered = await call("POST", "/jobs", job);
    expect(registered.status).toBe(201);
    const { credential } = registered.body as { credential: string };
    expect(registry.find(credential)).toBeDefined();
    expect((await call("POST", "/jobs", job)).status).toBe(409);

    const usage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    expect(await call("GET", `/jobs/${JOB_ID}`)).toEqual({ status: 200, body: usage });
    expect(await call("DELETE", `/jobs/${JOB_ID}`)).toEqual({ status: 200, body: usage });
    expect(await call("DELETE", `/jobs/${JOB_ID}`)).toEqual({ status: 200, body: usage });
    expect(registry.find(credential)).toBeUndefined();
    expect(logs.join()).not.toContain(credential);
  });

  it("refuses a wrong token before anything else", async () => {
    expect((await call("POST", "/jobs", job, "wrong")).status).toBe(401);
    expect((await call("GET", "/nothing", undefined, "")).status).toBe(401);
  });

  it.each([
    ["POST", "/jobs", { ...job, extra: 1 }, 400],
    ["POST", "/jobs", { ...job, maxCostUsd: 0 }, 400],
    ["GET", "/jobs", undefined, 404],
    ["GET", "/jobs/not-an-id", undefined, 404],
    ["GET", "/jobs/01890a5d-ac96-774b-bcce-b302099a8058", undefined, 404],
    ["PUT", `/jobs/${JOB_ID}`, undefined, 405],
  ])("%s %s is refused", async (method, path, body, status) => {
    expect((await call(method, path, body)).status).toBe(status);
  });

  it("isn't served on the port that sandboxes reach", async () => {
    const proxy = createProxyServer({ registry, apiKey: API_KEY, log });
    const url = await listen(proxy);
    const res = await fetch(`${url}/jobs`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ ...job, jobId: "01890a5d-ac96-774b-bcce-b302099a8059" }),
    });
    expect(res.status).toBe(404);
    await close(proxy);
  });
});
