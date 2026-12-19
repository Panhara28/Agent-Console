import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brokerClient } from "./broker-client.js";

const TOKEN = "t".repeat(40);
const JOB = "019b2c1e-0000-7000-8000-000000000001";
const query = {
  type: "security_review" as const,
  maxTurns: 60,
  maxCostUsd: 5,
  timeLimitSeconds: 1800,
};

describe("brokerClient", () => {
  let server: Server;
  let url: string;
  let answer: (
    body: Buffer,
    path: string,
    auth: string | undefined,
  ) => { status: number; body: string };
  let closed = false;

  beforeEach(async () => {
    closed = false;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const { status, body } = answer(
          Buffer.concat(chunks),
          req.url ?? "",
          req.headers.authorization,
        );
        res.writeHead(status);
        res.end(body);
      });
      res.on("close", () => (closed = true));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const collect = async (gen: AsyncGenerator<unknown>) => {
    const all: unknown[] = [];
    for await (const item of gen) all.push(item);
    return all;
  };
  const client = () => brokerClient({ url, token: TOKEN });
  const end = {
    t: "end",
    reason: "exited",
    exitCode: 0,
    usage: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    usageKnown: true,
  };

  it("sends the job with its token, its limits and its input, and reads the lines", async () => {
    let seen: { body: string; path: string; auth: string | undefined } | undefined;
    answer = (body, path, auth) => {
      seen = { body: body.toString(), path, auth };
      return {
        status: 200,
        body: `${JSON.stringify({ t: "out", line: "hi" })}\n${JSON.stringify(end)}\n`,
      };
    };
    const lines = await collect(
      client().run(JOB, query, Buffer.from("input"), new AbortController().signal),
    );
    expect(lines).toEqual([{ t: "out", line: "hi" }, end]);
    expect(seen).toEqual({
      body: "input",
      path: `/jobs/${JOB}?type=security_review&maxTurns=60&maxCostUsd=5&timeLimitSeconds=1800`,
      auth: `Bearer ${TOKEN}`,
    });
  });

  it.each([
    ["a line that isn't JSON", "nope\n", "isn't JSON"],
    ["an unknown line", `${JSON.stringify({ t: "exec", cmd: "x" })}\n`, "invalid line"],
    ["no end line", `${JSON.stringify({ t: "out", line: "x" })}\n`, "ended early"],
  ])("refuses %s", async (_, body, message) => {
    answer = () => ({ status: 200, body });
    await expect(
      collect(client().run(JOB, query, Buffer.alloc(0), new AbortController().signal)),
    ).rejects.toThrow(message);
  });

  it("refuses an answer that isn't 200", async () => {
    answer = () => ({ status: 409, body: '{"error":"busy"}' });
    await expect(
      collect(client().run(JOB, query, Buffer.alloc(0), new AbortController().signal)),
    ).rejects.toThrow("409");
  });

  it("reads the slot, and counts any problem as busy", async () => {
    answer = () => ({ status: 200, body: '{"free":true}' });
    expect(await client().slotFree()).toBe(true);
    answer = () => ({ status: 200, body: '{"free":false}' });
    expect(await client().slotFree()).toBe(false);
    answer = () => ({ status: 401, body: '{"free":true}' });
    expect(await client().slotFree()).toBe(false);
    answer = () => ({ status: 200, body: "not json" });
    expect(await client().slotFree()).toBe(false);
    expect(await brokerClient({ url: "http://127.0.0.1:1", token: TOKEN }).slotFree()).toBe(false);
  });

  it("closes the connection when the job is aborted, which ends it in the broker", async () => {
    server.removeAllListeners("request");
    server.on("request", (_req, res) => {
      res.writeHead(200);
      res.write(`${JSON.stringify({ t: "out", line: "started" })}\n`);
      res.on("close", () => (closed = true));
    });
    const stop = new AbortController();
    const lines = client().run(JOB, query, Buffer.alloc(0), stop.signal);
    expect((await lines.next()).value).toEqual({ t: "out", line: "started" });
    stop.abort();
    await expect(lines.next()).rejects.toThrow();
    for (let i = 0; i < 100 && !closed; i++) await new Promise((r) => setTimeout(r, 10));
    expect(closed).toBe(true);
  });
});
