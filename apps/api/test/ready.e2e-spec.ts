import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { ReadyResponseSchema } from "@agent-console/shared";
import { createTestApp } from "./helpers";

describe("GET /ready (e2e)", () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("is public and reports ok when MySQL and Redis answer", async () => {
    const res = await request(app.getHttpServer()).get("/ready").expect(200);
    expect(ReadyResponseSchema.parse(res.body)).toEqual({ status: "ok" });
  });
});
