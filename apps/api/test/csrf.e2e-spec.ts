import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { ProbeModule } from "./fixtures/probe.module";
import { createTestApp, TEST_ORIGIN } from "./helpers";

describe("CSRF, body and CORS rules (e2e)", () => {
  let app: INestApplication;
  const post = () => request(app.getHttpServer()).post("/probe/echo");

  beforeAll(async () => {
    app = await createTestApp([ProbeModule]);
  });

  afterAll(async () => {
    await app.close();
  });

  it("accepts JSON from the allowed origin", async () => {
    const res = await post().set("Origin", TEST_ORIGIN).send({ name: "ok" }).expect(200);
    expect(res.body).toEqual({ name: "ok" });
  });

  it("refuses a request without an Origin header", async () => {
    await post().send({ name: "ok" }).expect(403);
  });

  it("refuses a request from another origin", async () => {
    await post().set("Origin", "https://evil.example.com").send({ name: "ok" }).expect(403);
  });

  it("refuses a form post with 415", async () => {
    await post().set("Origin", TEST_ORIGIN).type("form").send("name=ok").expect(415);
  });

  it("rejects unknown fields with 400 without echoing values", async () => {
    const res = await post()
      .set("Origin", TEST_ORIGIN)
      .send({ name: "ok", role: "admin-secret-value" })
      .expect(400);
    expect(JSON.stringify(res.body)).not.toContain("admin-secret-value");
  });

  it("rejects malformed JSON with 400", async () => {
    await post()
      .set("Origin", TEST_ORIGIN)
      .set("Content-Type", "application/json")
      .send("{bad")
      .expect(400);
  });

  it("rejects bodies over 100 kb with 413", async () => {
    await post()
      .set("Origin", TEST_ORIGIN)
      .send({ name: "x".repeat(101 * 1024) })
      .expect(413);
  });

  it("lets the web app send Idempotency-Key and read Retry-After", async () => {
    const preflight = await request(app.getHttpServer())
      .options("/probe/echo")
      .set("Origin", TEST_ORIGIN)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type,idempotency-key");
    expect(preflight.headers["access-control-allow-headers"]).toBe(
      "Content-Type,Idempotency-Key,Last-Event-ID",
    );

    const res = await post().set("Origin", TEST_ORIGIN).send({ name: "ok" }).expect(200);
    expect(res.headers["access-control-expose-headers"]).toBe("Retry-After");
  });

  it("answers CORS preflights only for the allowed origin, with credentials", async () => {
    const allowed = await request(app.getHttpServer())
      .options("/probe/echo")
      .set("Origin", TEST_ORIGIN)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type");
    expect(allowed.headers["access-control-allow-origin"]).toBe(TEST_ORIGIN);
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

    const denied = await request(app.getHttpServer())
      .options("/probe/echo")
      .set("Origin", "https://evil.example.com")
      .set("Access-Control-Request-Method", "POST");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
