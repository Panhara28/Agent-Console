import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { JSON_BODY_LIMIT } from "../src/app";
import { GITHUB_WEBHOOK_PATH } from "../src/github/webhook.constants";
import { fixture, sendWebhook, sign } from "./github-webhooks";
import { createTestApp, TEST_ORIGIN } from "./helpers";

describe("POST /webhooks/github: signature and body rules (e2e)", () => {
  let app: INestApplication;
  const ping = JSON.stringify(fixture("ping"));

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("accepts a validly signed delivery without a session or an Origin", async () => {
    const res = await sendWebhook(app, "ping", ping).expect(200);
    expect(res.body).toEqual({ status: "ignored" });
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it.each([
    ["missing", null],
    ["made with another secret", sign(ping, "another-secret-0123456789")],
    ["for another body", sign(`${ping} `)],
    ["truncated", sign(ping).slice(0, -2)],
    ["without the sha256= prefix", sign(ping).slice(7)],
    ["not hex", `sha256=${"g".repeat(64)}`],
  ])("refuses a signature that is %s with 401", async (_name, signature) => {
    const res = await sendWebhook(app, "ping", ping, { signature }).expect(401);
    expect(res.body).toEqual({
      statusCode: 401,
      error: "Unauthorized",
      message: "Invalid webhook signature",
    });
  });

  it("checks the signature before parsing: an unsigned malformed body is 401, not 400", async () => {
    await sendWebhook(app, "ping", "{bad", { signature: null }).expect(401);
  });

  it("refuses a signed but malformed body with 400, without quoting it", async () => {
    const res = await sendWebhook(app, "ping", '{"a":"canary"x}').expect(400);
    expect(res.body.message).toBe("Malformed webhook payload");
    expect(res.text).not.toContain("canary");
  });

  it.each([
    ["no delivery id", { "X-GitHub-Event": "ping" }],
    ["a malformed delivery id", { "X-GitHub-Event": "ping", "X-GitHub-Delivery": "1 OR 1=1" }],
    ["no event", { "X-GitHub-Delivery": randomUUID() }],
    ["a malformed event", { "X-GitHub-Event": "../ping", "X-GitHub-Delivery": randomUUID() }],
  ])("refuses a signed request with %s (400)", async (_name, headers) => {
    await request(app.getHttpServer())
      .post(GITHUB_WEBHOOK_PATH)
      .set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", sign(ping))
      .set(headers as Record<string, string>)
      .send(ping)
      .expect(400);
  });

  it("accepts a body over the JSON limit, and refuses one over 1 MB with 413", async () => {
    expect(JSON_BODY_LIMIT).toBe("100kb");
    await sendWebhook(app, "ping", { pad: "x".repeat(900 * 1024) }).expect(200);
    const res = await sendWebhook(app, "ping", { pad: "x".repeat(1024 * 1024) }).expect(413);
    expect(res.body).toEqual({ statusCode: 413, message: "Request body too large" });
  });

  it("refuses a compressed body with 415, even when signed", async () => {
    const body = gzipSync(ping);
    const req = request(app.getHttpServer())
      .post(GITHUB_WEBHOOK_PATH)
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .set("X-GitHub-Event", "ping")
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-Hub-Signature-256", sign(body));
    req.write(body);
    await req.expect(415);
  });

  it.each(["/Webhooks/GitHub", "/webhooks/github/"])(
    "never accepts another spelling of the path: %s",
    async (path) => {
      const res = await sendWebhook(app, "ping", ping, { path });
      expect([401, 404]).toContain(res.status);
    },
  );

  it("leaves the CSRF and body rules of other routes alone", async () => {
    // No Origin: still refused, signature or not.
    await sendWebhook(app, "ping", ping, { path: "/auth/logout" }).expect(403);
    await request(app.getHttpServer())
      .post("/auth/login")
      .set("Origin", TEST_ORIGIN)
      .send({ email: "a@b.co", password: "x".repeat(200 * 1024) })
      .expect(413);
  });

  it("answers only POST", async () => {
    await request(app.getHttpServer()).get(GITHUB_WEBHOOK_PATH).expect(404);
  });
});
