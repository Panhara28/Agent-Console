import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHealthServer, parsePort } from "./health.js";

describe("worker health server", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createHealthServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it("GET /health returns 200 with an ok status", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("returns 404 for other paths", async () => {
    const res = await fetch(`${baseUrl}/jobs`);
    expect(res.status).toBe(404);
  });

  it("returns 404 for non-GET methods on /health", async () => {
    const res = await fetch(`${baseUrl}/health`, { method: "POST" });
    expect(res.status).toBe(404);
  });
});

describe("parsePort", () => {
  it("uses the fallback when unset", () => {
    expect(parsePort(undefined, 4100)).toBe(4100);
    expect(parsePort("", 4100)).toBe(4100);
  });

  it("parses a valid port", () => {
    expect(parsePort("5000", 4100)).toBe(5000);
  });

  it.each(["0", "70000", "abc", "1.5"])("rejects %s", (value) => {
    expect(() => parsePort(value, 4100)).toThrow("Invalid port");
  });
});
