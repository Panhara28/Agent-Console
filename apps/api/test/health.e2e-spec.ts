import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { HealthResponseSchema } from "@agent-console/shared";
import { configureApp } from "../src/app";
import { AppModule } from "../src/app.module";

describe("API (e2e)", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /health returns 200 with an ok status", async () => {
    const res = await request(app.getHttpServer()).get("/health").expect(200);
    expect(HealthResponseSchema.parse(res.body)).toEqual({ status: "ok" });
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("returns 404 for an unknown route", async () => {
    await request(app.getHttpServer()).get("/does-not-exist").expect(404);
  });
});
