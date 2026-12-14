import type { INestApplication, LoggerService } from "@nestjs/common";
import type Redis from "ioredis";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { ProbeModule } from "./fixtures/probe.module";
import {
  clearRedisPrefix,
  createTestApp,
  parseSetCookies,
  postJson,
  rateLimitPrefixOf,
  TEST_ORIGIN,
  testRedis,
  userWithPassword,
} from "./helpers";

/**
 * Sends recognisable values in cookies, headers and passwords through every kind of request
 * (success, 400, 401, 403, 413, 415, 429, refresh reuse, logout, a 500) and checks that none of
 * them shows up in anything logged, or in any response body or header other than Set-Cookie.
 */
describe("no headers, cookies or passwords in logs or responses (e2e)", () => {
  const CANARY = "c4n4ry";
  const canaryCookie = `__Host-ac_at=${CANARY}-at; __Host-ac_rt=${CANARY}-rt; other=${CANARY}-other`;
  const canaryPassword = `${CANARY}-password-value`;

  let app: INestApplication;
  let prisma: PrismaService;
  let redis: Redis;
  const logged: string[] = [];
  const responses: string[] = [];
  const secrets = new Set<string>([CANARY]);
  const spies: jest.SpyInstance[] = [];

  const capture = (...args: unknown[]) => {
    logged.push(
      args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(" "),
    );
  };
  const logger: LoggerService = {
    log: capture,
    error: capture,
    warn: capture,
    debug: capture,
    verbose: capture,
    fatal: capture,
  };

  function keep(res: request.Response): request.Response {
    const headers = { ...(res.headers as Record<string, unknown>) };
    delete headers["set-cookie"];
    responses.push(JSON.stringify({ status: res.status, headers, body: res.body, text: res.text }));
    return res;
  }

  beforeAll(async () => {
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream);
      spies.push(
        jest.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
          logged.push(String(chunk));
          return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof stream.write),
      );
    }
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(jest.spyOn(console, method).mockImplementation(capture));
    }
    app = await createTestApp([ProbeModule], { logger, rateLimit: { emailLimit: 2 } });
    prisma = app.get(PrismaService);
    redis = testRedis();
  });

  afterAll(async () => {
    for (const spy of spies) spy.mockRestore();
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await app.close();
  });

  it("leaks nothing across every kind of request", async () => {
    const http = () => request(app.getHttpServer());
    const user = await userWithPassword(prisma);
    secrets.add(user.password);

    // Successful login, then rotation and reuse of a real refresh token.
    const login = keep(
      await postJson(app, "/auth/login", { email: user.email, password: user.password })
        .set("User-Agent", `${CANARY}-ua`)
        .expect(200),
    );
    const issued = parseSetCookies(login);
    const at = issued.get("__Host-ac_at")?.value ?? "";
    const rt = issued.get("__Host-ac_rt")?.value ?? "";
    secrets.add(at).add(rt);
    const sessionCookie = `__Host-ac_at=${at}; __Host-ac_rt=${rt}`;
    keep(await postJson(app, "/auth/refresh", {}, sessionCookie).expect(204));
    keep(await postJson(app, "/auth/refresh", {}, sessionCookie).expect(401)); // reuse
    keep(await postJson(app, "/auth/logout", {}, sessionCookie).expect(204));

    // Failures with canary cookies, headers and passwords.
    keep(
      await postJson(
        app,
        "/auth/login",
        { email: user.email, password: canaryPassword },
        canaryCookie,
      )
        .set("Authorization", `Bearer ${CANARY}-auth`)
        .expect(401),
    );
    // emailLimit is 2: a second failure, then the third attempt is refused.
    keep(
      await postJson(app, "/auth/login", { email: user.email, password: canaryPassword }).expect(
        401,
      ),
    );
    keep(
      await postJson(app, "/auth/login", { email: user.email, password: canaryPassword }).expect(
        429,
      ),
    );
    keep(
      await postJson(app, "/auth/login", {
        email: "someone@example.com",
        password: `${canaryPassword}${"x".repeat(200)}`,
      }).expect(400),
    );
    keep(
      await postJson(app, "/auth/login", {
        email: "someone@example.com",
        password: canaryPassword,
        extra: `${CANARY}-extra`,
      }).expect(400),
    );
    keep(
      await http()
        .post("/auth/login")
        .set("Origin", TEST_ORIGIN)
        .set("Content-Type", "application/json")
        .send(`{"email":"a@b.co","password":"${canaryPassword}"`) // malformed JSON
        .expect(400),
    );
    // V8 quotes the characters just before an unexpected token: here, the end of the password
    // (the canary).
    const parseError = keep(
      await http()
        .post("/auth/login")
        .set("Origin", TEST_ORIGIN)
        .set("Content-Type", "application/json")
        .send(`{"email":"a@b.co","password":"pw-ending-in-${CANARY}","x":y}`)
        .expect(400),
    );
    expect(parseError.body).toEqual({ statusCode: 400, message: "Malformed request body" });
    keep(
      await http()
        .post("/auth/login")
        .set("Origin", TEST_ORIGIN)
        .set("Content-Type", "application/json")
        .send(
          JSON.stringify({ email: "a@b.co", password: canaryPassword, pad: "x".repeat(200_000) }),
        )
        .expect(413),
    );
    keep(
      await http()
        .post("/auth/login")
        .set("Origin", `https://${CANARY}.example`)
        .set("Content-Type", "application/json")
        .set("Cookie", canaryCookie)
        .send(JSON.stringify({ email: "a@b.co", password: canaryPassword }))
        .expect(403),
    );
    keep(
      await http()
        .post("/auth/login")
        .set("Origin", TEST_ORIGIN)
        .type("form")
        .send(`email=a%40b.co&password=${canaryPassword}`)
        .expect(415),
    );
    keep(await postJson(app, "/auth/logout", {}, canaryCookie).expect(204));
    keep(await http().get("/auth/me").set("Cookie", canaryCookie).expect(401));
    keep(await http().get("/audit-logs").set("Cookie", canaryCookie).expect(401));
    keep(
      await http()
        .get("/probe/boom")
        .set("Cookie", canaryCookie)
        .set("X-Api-Key", `${CANARY}-key`)
        .expect(500),
    );

    // The 500 must actually have been logged, or this test proves nothing about error logging.
    expect(logged.join("\n")).toContain("probe failure");

    for (const secret of secrets) {
      expect({ secret, inLogs: logged.some((line) => line.includes(secret)) }).toEqual({
        secret,
        inLogs: false,
      });
      expect({ secret, inResponses: responses.some((r) => r.includes(secret)) }).toEqual({
        secret,
        inResponses: false,
      });
    }
  });
});
