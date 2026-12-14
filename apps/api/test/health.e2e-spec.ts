import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { HealthResponseSchema } from "@agent-console/shared";
import { createTestApp } from "./helpers";

describe("API (e2e)", () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /health is public and returns an ok status", async () => {
    const res = await request(app.getHttpServer()).get("/health").expect(200);
    expect(HealthResponseSchema.parse(res.body)).toEqual({ status: "ok" });
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("returns 404 for an unknown route", async () => {
    await request(app.getHttpServer()).get("/does-not-exist").expect(404);
  });
});
