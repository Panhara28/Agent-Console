import { request, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { type GatewayJob, JobRegistry } from "./jobs.js";
import { MAX_BODY_BYTES, MAX_JOB_PARALLEL_REQUESTS } from "./policy.js";
import { createProxyServer } from "./proxy-server.js";
import { RECORDED } from "./recorded-request.js";
import {
  API_KEY,
  close,
  FakeAnthropic,
  JOB_ID,
  listen,
  STREAM,
  STREAM_COST_USD,
  until,
} from "./test-support.js";

const { jest } = import.meta;

describe("the proxy", () => {
  const anthropic = new FakeAnthropic();
  const logs: string[] = [];
  let registry: JobRegistry;
  let proxy: Server;
  let url: string;
  let credential: string;

  const register = (maxCostUsd = 5) =>
    registry.register({ jobId: JOB_ID, maxCostUsd, timeLimitSeconds: 60 }) ?? "";
  const post = (
    body: unknown = RECORDED,
    { headers = {}, path = "/v1/messages?beta=true", signal }: PostOptions = {},
  ) =>
    fetch(url + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": credential,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  interface PostOptions {
    headers?: Record<string, string>;
    path?: string;
    signal?: AbortSignal;
  }
  const usage = () => registry.usage(JOB_ID);

  beforeAll(async () => {
    const origin = await listen(anthropic.server);
    registry = new JobRegistry();
    proxy = createProxyServer({
      get registry() {
        return registry;
      },
      apiKey: API_KEY,
      origin,
      log: (...entry) => logs.push(JSON.stringify(entry)),
    });
    url = await listen(proxy);
  });

  beforeEach(() => {
    anthropic.reset();
    logs.length = 0;
    registry = new JobRegistry();
    credential = register();
  });

  afterEach(() => registry.endAll());
  afterAll(async () => {
    await close(proxy);
    await close(anthropic.server);
  });

  it("replaces the credential, passes the stream on and counts its cost", async () => {
    const res = await post(RECORDED, { headers: { "anthropic-beta": "effort-2025-11-24" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe(STREAM.start + STREAM.text + STREAM.delta + STREAM.stop);

    expect(anthropic.received).toHaveLength(1);
    const [sent] = anthropic.received;
    expect(sent?.url).toBe("/v1/messages?beta=true");
    expect(sent?.headers["x-api-key"]).toBe(API_KEY);
    expect(sent?.headers["anthropic-beta"]).toBe("effort-2025-11-24");
    const { metadata, ...rest } = RECORDED;
    expect(metadata).toBeDefined();
    expect(sent?.body).toEqual(rest);
    expect(usage()).toEqual({
      turns: 1,
      inputTokens: 13_000,
      outputTokens: 500,
      costUsd: STREAM_COST_USD,
    });
  });

  it("sends none of the sandbox's other headers, and never its credential", async () => {
    await (
      await post(RECORDED, {
        headers: { authorization: "Bearer x", cookie: "a=b", "x-leak": "1", "user-agent": "cli" },
      })
    ).text();
    const headers = anthropic.received[0]?.headers ?? {};
    expect(headers).not.toHaveProperty("authorization");
    expect(headers).not.toHaveProperty("cookie");
    expect(headers).not.toHaveProperty("x-leak");
    expect(headers["user-agent"]).toBe("agent-console-gateway");
    expect(JSON.stringify(anthropic.received)).not.toContain(credential);
    expect(logs.join()).not.toContain(credential);
  });

  it.each([
    ["no credential", { headers: { "x-api-key": "" } }, 401],
    ["a wrong credential", { headers: { "x-api-key": "acj_wrong" } }, 401],
    ["the real key", { headers: { "x-api-key": API_KEY } }, 401],
    ["another path", { path: "/v1/files" }, 404],
    ["batches", { path: "/v1/messages/batches" }, 404],
    ["a path with dots", { path: "/v1/messages/%2e%2e/files" }, 404],
    ["another query", { path: "/v1/messages?beta=true&x=1" }, 400],
    ["an unknown beta", { headers: { "anthropic-beta": "effort-2025-11-24,mcp-client" } }, 400],
    ["another API version", { headers: { "anthropic-version": "2026-10-21" } }, 400],
  ])("refuses %s", async (_, options: PostOptions, status) => {
    const res = await post(RECORDED, options);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ type: "error" });
    expect(anthropic.received).toHaveLength(0);
    expect(usage()?.costUsd).toBe(0);
  });

  it("refuses a body that isn't allowed, without quoting it", async () => {
    const res = await post({ ...RECORDED, model: "SECRET-TEXT" });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("SECRET-TEXT");
    expect((await post("{not json")).status).toBe(400);
    expect((await post(" ".repeat(MAX_BODY_BYTES + 1))).status).toBe(413);
    expect(anthropic.received).toHaveLength(0);
  });

  it.each(["messages", "content", "tools"])(
    "refuses a body with millions of small values in %s before checking it",
    async (where) => {
      const values = `[${"{},".repeat(1_300_000)}{}]`;
      const body = { ...RECORDED, [where]: "HERE", ...(where === "content" ? nested : {}) };
      const json = JSON.stringify(body).replace('"HERE"', values);
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
        const started = performance.now();
        const res = await post(json, { path });
        expect(res.status).toBe(400);
        expect(await res.text()).toContain("too many values");
        expect(performance.now() - started).toBeLessThan(1_500);
      }
    },
  );
  const nested = { content: undefined, messages: [{ role: "user", content: "HERE" }] };

  it("logs a refusal once, however often it happens", async () => {
    const found = registry.find(credential);
    for (let i = 0; i < MAX_JOB_PARALLEL_REQUESTS; i++) found?.enter();
    for (let i = 0; i < 5; i++) expect((await post()).status).toBe(429);
    expect(logs).toHaveLength(1);
  });

  it("stops reading a body when the job ends", async () => {
    let closed = false;
    const req = request(`${url}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": credential, "anthropic-version": "2023-06-01" },
    });
    req.on("error", () => undefined).on("close", () => (closed = true));
    const enter = jest.spyOn(registry.find(credential) as GatewayJob, "enter");
    req.write("{");
    await until("the request is being read", () => enter.mock.calls.length === 1);
    registry.end(JOB_ID);
    await until("the connection is closed", () => closed);
  });

  it("closes a connection that pipelines requests, and stops the one running", async () => {
    let running = 0;
    anthropic.answer = (res) => {
      running++;
      res.once("close", () => running--);
    };
    const body = JSON.stringify({ ...RECORDED, max_tokens: 1 });
    const one =
      `POST /v1/messages HTTP/1.1\r\nHost: x\r\nx-api-key: ${credential}\r\n` +
      `anthropic-version: 2023-06-01\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    const socket = connect(Number(new URL(url).port), "127.0.0.1");
    let closed = false;
    socket.on("close", () => (closed = true)).on("error", () => undefined);
    socket.write(one.repeat(3));
    await until("the connection is closed", () => closed);
    await until("nothing runs", () => running === 0);
    expect(anthropic.received.length).toBeLessThanOrEqual(1);
  });

  it("serves requests one after another on one connection", async () => {
    const body = JSON.stringify({ ...RECORDED, max_tokens: 1 });
    for (let i = 0; i < 12; i++) {
      const res = await post(body, { headers: { connection: "keep-alive" } });
      expect(await res.text()).toContain("message_stop");
    }
    expect(anthropic.received).toHaveLength(12);
  });

  it("sends what it checked when a field is there twice", async () => {
    // The same key twice: JSON.parse keeps the last, which is the checked one.
    const body = `{"model":"claude-fable-5-2",${JSON.stringify(RECORDED).slice(1)}`;
    await (await post(body)).text();
    expect(anthropic.received[0]?.body.model).toBe("claude-opus-5-5");
  });

  it("asks for a token count before it refuses a large request for its budget", async () => {
    const large = { ...RECORDED, system: "x".repeat(1_000_000) };
    expect(await (await post(large)).text()).toContain("message_stop");
    expect(anthropic.received.map((request) => request.url)).toEqual([
      "/v1/messages/count_tokens?beta=true",
      "/v1/messages?beta=true",
    ]);
    const counted = anthropic.received[0]?.body ?? {};
    for (const key of ["max_tokens", "stream", "metadata"]) expect(counted).not.toHaveProperty(key);

    anthropic.received.length = 0;
    anthropic.inputTokens = 900_000;
    const res = await post(large);
    expect(res.status).toBe(403);
    expect(anthropic.received.map((request) => request.url)).toEqual([
      "/v1/messages/count_tokens?beta=true",
    ]);
  });

  it("two requests in parallel can't take the same money", async () => {
    registry.end(JOB_ID);
    registry = new JobRegistry();
    credential = register(1);
    const open: ServerResponse[] = [];
    anthropic.answer = (res) => open.push(res);
    const first = post();
    await until("the first is sent", () => open.length === 1);
    expect((await post()).status).toBe(403);
    expect(open).toHaveLength(1);
    open.forEach(FakeAnthropic.complete);
    expect((await first).status).toBe(200);
  });

  it("counts the whole reservation when the stream breaks", async () => {
    anthropic.answer = (res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(STREAM.start, () => res.destroy());
    };
    await expect(post().then((res) => res.text())).rejects.toThrow();
    // 32,000 output tokens alone are $0.64.
    expect(usage()?.costUsd).toBeGreaterThan(0.64);
  });

  it("stops the request to Anthropic when the client leaves, and counts it in full", async () => {
    let upstreamClosed = false;
    anthropic.answer = (res) => {
      res.once("close", () => (upstreamClosed = true));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(STREAM.start);
    };
    const client = new AbortController();
    await post(RECORDED, { signal: client.signal });
    client.abort();
    await until("the request is stopped", () => upstreamClosed);
    expect(usage()?.costUsd).toBeGreaterThan(0.64);
  });

  it("cuts off a running request when its job ends, and takes no more", async () => {
    let upstreamClosed = false;
    anthropic.answer = (res) => {
      res.once("close", () => (upstreamClosed = true));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(STREAM.start);
    };
    const res = await post();
    const final = registry.end(JOB_ID);
    await expect(res.text()).rejects.toThrow();
    await until("the request is stopped", () => upstreamClosed);
    expect(final?.costUsd).toBeGreaterThan(0.64);
    expect((await post()).status).toBe(401);
  });

  it("doesn't count a request that Anthropic refused, and passes the answer on", async () => {
    const error = { type: "error", error: { type: "rate_limit_error", message: "org-detail" } };
    anthropic.answer = (res) => {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "7" });
      res.end(JSON.stringify(error));
    };
    const res = await post();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("7");
    expect(await res.json()).toEqual({
      type: "error",
      error: { type: "rate_limit_error", message: "Anthropic answered with status 429" },
    });
    expect(usage()?.costUsd).toBe(0);
  });

  it("hides the details when Anthropic refuses the API key", async () => {
    anthropic.answer = (res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "org-detail" } }));
    };
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("org-detail");
  });

  it("never follows a redirect with the key", async () => {
    anthropic.answer = (res) => {
      res.writeHead(307, { Location: "/elsewhere" });
      res.end();
    };
    expect((await post()).status).toBe(502);
    expect(anthropic.received).toHaveLength(1);
  });

  it("limits requests in parallel", async () => {
    const open: ServerResponse[] = [];
    anthropic.answer = (res) => open.push(res);
    const small = { ...RECORDED, max_tokens: 1 };
    const running = Array.from({ length: MAX_JOB_PARALLEL_REQUESTS }, () => post(small));
    await until("all are sent", () => open.length === MAX_JOB_PARALLEL_REQUESTS);
    expect((await post(small)).status).toBe(429);
    open.forEach(FakeAnthropic.complete);
    for (const res of await Promise.all(running)) expect(res.status).toBe(200);
  });

  it("counts tokens for the sandbox, under the same rules", async () => {
    const { model, messages } = RECORDED;
    const path = "/v1/messages/count_tokens?beta=true";
    const res = await post({ model, messages }, { path });
    expect(await res.json()).toEqual({ input_tokens: 1_000 });
    expect((await post({ model, messages, mcp_servers: [] }, { path })).status).toBe(400);
  });

  it("answers GET /health", async () => {
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ status: "ok" });
  });
});
