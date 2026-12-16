import { createPrivateKey } from "node:crypto";
import { inspect } from "node:util";
import type { INestApplication, LoggerService } from "@nestjs/common";
import type Redis from "ioredis";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub, json } from "./fake-github";
import { ProbeModule } from "./fixtures/probe.module";
import {
  connectRepository,
  fixture,
  from,
  sendWebhook,
  sign,
  webhookSecret,
} from "./github-webhooks";
import {
  clearRedisPrefix,
  createTestApp,
  parseSetCookies,
  postJson,
  rateLimitPrefixOf,
  sessionCookieHeader,
  signedInUser,
  TEST_ORIGIN,
  testConfig,
  testRedis,
  userWithPassword,
} from "./helpers";

/**
 * Sends recognisable values in cookies, headers and passwords through every kind of request
 * (success, 400, 401, 403, 413, 415, 429, 503, refresh reuse, logout, a 500) and checks that none of
 * them shows up in anything logged, or in any response body or header other than Set-Cookie.
 */
describe("no headers, cookies or passwords in logs or responses (e2e)", () => {
  const CANARY = "c4n4ry";
  const canaryCookie = `__Host-ac_at=${CANARY}-at; __Host-ac_rt=${CANARY}-rt; other=${CANARY}-other`;
  const canaryPassword = `${CANARY}-password-value`;

  let app: INestApplication;
  let prisma: PrismaService;
  /** Holds a row lock for the 503 case; separate from the app's pool. */
  let holderClient: PrismaService;
  let redis: Redis;
  const github = new FakeGitHub(`ghs_${CANARY}`);
  const logged: string[] = [];
  const responses: string[] = [];
  const secrets = new Set<string>([CANARY]);
  const spies: jest.SpyInstance[] = [];

  const capture = (...args: unknown[]) => {
    // Objects in full: an error can hold a request with its headers.
    logged.push(
      args
        .map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10, showHidden: true })))
        .join(" "),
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
    app = await createTestApp([ProbeModule], {
      logger,
      rateLimit: { emailLimit: 2 },
      githubFetch: github.fetch,
    });
    prisma = app.get(PrismaService);
    holderClient = new PrismaService(testConfig().DATABASE_URL);
    redis = testRedis();
  });

  afterAll(async () => {
    for (const spy of spies) spy.mockRestore();
    await clearRedisPrefix(redis, rateLimitPrefixOf(app));
    await redis.quit();
    await holderClient.$disconnect();
    await app.close();
  });

  it("leaks nothing across every kind of request", async () => {
    const http = () => request(app.getHttpServer());
    const auditWatermark =
      (await prisma.auditLog.findFirst({ orderBy: { id: "desc" }, select: { id: true } }))?.id ??
      0n;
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

    // POST /auth/password: wrong current password, a password too long to be valid (400), then
    // a real change whose new password is a canary.
    const changing = await userWithPassword(prisma);
    const changingLogin = await postJson(app, "/auth/login", {
      email: changing.email,
      password: changing.password,
    }).expect(200);
    const changingCookie = sessionCookieHeader(changingLogin);
    const newCanary = `${CANARY}-new-password`;
    secrets.add(changing.password).add(newCanary);
    keep(
      await postJson(
        app,
        "/auth/password",
        { currentPassword: canaryPassword, newPassword: newCanary },
        changingCookie,
      ).expect(403),
    );
    keep(
      await postJson(
        app,
        "/auth/password",
        { currentPassword: canaryPassword, newPassword: `${newCanary}${"x".repeat(200)}` },
        changingCookie,
      ).expect(400),
    );
    const changed = keep(
      await postJson(
        app,
        "/auth/password",
        { currentPassword: changing.password, newPassword: newCanary },
        changingCookie,
      ).expect(204),
    );
    for (const cookie of parseSetCookies(changed).values()) secrets.add(cookie.value);

    // POST /users with an admin-chosen canary password: created, duplicate, weak and invalid.
    const admin = await signedInUser(prisma, "admin");
    const createdEmail = `created-${Date.now()}@example.test`;
    const adminPassword = `${CANARY}-admin-chosen-password`;
    secrets.add(adminPassword);
    keep(
      await postJson(
        app,
        "/users",
        { email: createdEmail, role: "viewer", password: adminPassword },
        admin.cookie,
      ).expect(201),
    );
    keep(
      await postJson(
        app,
        "/users",
        { email: createdEmail, role: "viewer", password: adminPassword },
        admin.cookie,
      ).expect(409),
    );
    keep(
      await postJson(
        app,
        "/users",
        { email: `weak-${Date.now()}@example.test`, role: "viewer", password: CANARY },
        admin.cookie,
      ).expect(400),
    );
    keep(
      await postJson(
        app,
        "/users",
        {
          email: `extra-${Date.now()}@example.test`,
          role: "viewer",
          password: adminPassword,
          x: 1,
        },
        admin.cookie,
      ).expect(400),
    );

    // Forced password change: an admin-chosen canary initial password, a blocked request (403
    // password_change_required) carrying the real session cookies, and the change to a canary
    // new password.
    const initialCanary = `${CANARY}-initial-password`;
    const forcedNewCanary = `${CANARY}-forced-new-password`;
    secrets.add(initialCanary).add(forcedNewCanary);
    const forced = await userWithPassword(prisma, {
      password: initialCanary,
      mustChangePassword: true,
    });
    const forcedLogin = keep(
      await postJson(app, "/auth/login", { email: forced.email, password: initialCanary })
        .set("User-Agent", `${CANARY}-forced-ua`)
        .expect(200),
    );
    for (const cookie of parseSetCookies(forcedLogin).values()) secrets.add(cookie.value);
    const forcedCookie = sessionCookieHeader(forcedLogin);
    const blocked = keep(
      await http()
        .get("/users")
        .set("Cookie", forcedCookie)
        .set("Authorization", `Bearer ${CANARY}-auth`)
        .expect(403),
    );
    expect(blocked.body).toEqual({
      statusCode: 403,
      error: "Forbidden",
      message: "Password change required",
      code: "password_change_required",
    });
    keep(
      await postJson(
        app,
        "/auth/password",
        { currentPassword: canaryPassword, newPassword: forcedNewCanary },
        forcedCookie,
      ).expect(403),
    );
    const forcedChanged = keep(
      await postJson(
        app,
        "/auth/password",
        { currentPassword: initialCanary, newPassword: forcedNewCanary },
        forcedCookie,
      ).expect(204),
    );
    for (const cookie of parseSetCookies(forcedChanged).values()) secrets.add(cookie.value);

    // GitHub webhooks: a canary in the body, the signature and the secret, for every outcome.
    const repository = await connectRepository(prisma);
    const hook = from(repository, fixture("pull_request.opened"));
    hook.pull_request.title = `${CANARY}-title`;
    const hookBody = JSON.stringify(hook);
    secrets.add(webhookSecret()).add(sign(hookBody).slice("sha256=".length));
    keep(await sendWebhook(app, "pull_request", hookBody).expect(200)); // processed
    keep(await sendWebhook(app, "pull_request", hookBody).expect(200)); // duplicate
    keep(await sendWebhook(app, "ping", hookBody).expect(200)); // ignored
    keep(
      await sendWebhook(app, "pull_request", hookBody, { signature: `${CANARY}-sig` }).expect(401),
    );
    const brokenBody = `{"title":"${CANARY}"x}`;
    secrets.add(sign(brokenBody).slice("sha256=".length));
    keep(await sendWebhook(app, "pull_request", brokenBody).expect(400));
    hook.pull_request.head.sha = `${CANARY}-not-a-sha`;
    keep(await sendWebhook(app, "pull_request", hook).expect(400));
    // The refusal must actually have been logged, or this proves nothing about its content.
    expect(logged.join("\n")).toContain("Refused 1 webhook(s) with an invalid signature");

    // Connecting a repository: the App's key, its JWTs and the installation tokens, for success,
    // not installed, wrong permissions, and GitHub failing (with and without an answer) after it
    // issued a token.
    const connect = (target: { owner: string; name: string }) =>
      postJson(app, "/repositories", { owner: target.owner, name: target.name }, admin.cookie);
    keep(await connect(github.add()).expect(200));
    keep(await connect(github.add({ installation: null })).expect(404));
    const excessive = github.add();
    if (excessive.installation) excessive.installation.permissions.secrets = "write";
    keep(await connect(excessive).expect(409));
    for (const failure of [
      () => json(401, { message: `${CANARY}-github-message` }),
      () => Promise.reject(new TypeError(`${CANARY}-network-detail`)),
    ]) {
      const target = github.add();
      github.intercept = (call) => (call.endsWith(target.name) ? failure() : undefined);
      keep(await connect(target).expect(502));
    }
    expect(logged.join("\n")).toContain("GitHub request failed: refused (401)");
    expect(logged.join("\n")).toContain("GitHub request failed: unavailable");
    // At least one JWT and the three tokens.
    expect(github.credentials.size).toBeGreaterThanOrEqual(4);
    for (const credential of github.credentials) secrets.add(credential);
    const keyBase64 = process.env.GITHUB_APP_PRIVATE_KEY_BASE64 ?? "";
    // As GitHub supplies it (PKCS#1), and as Octokit gets it (PKCS#8), whose lines all differ.
    const pem = Buffer.from(keyBase64, "base64").toString();
    const converted = createPrivateKey(pem).export({ type: "pkcs8", format: "pem" }) as string;
    const keyLines = [pem, converted].flatMap((key) => key.trim().split("\n").slice(1, -1));
    expect(new Set(keyLines).size).toBeGreaterThan(40);
    for (const line of [keyBase64, "PRIVATE KEY-----", ...keyLines]) {
      // A last line of a few characters could match anything.
      if (line.length >= 16) secrets.add(line);
    }

    // 503: a login queued behind a held row lock gives up (DatabaseBusyFilter). Canary password,
    // cookies and Authorization header must reach neither its warning nor the response.
    const busyPassword = `${CANARY}-busy-password`;
    secrets.add(busyPassword);
    const busy = await userWithPassword(prisma, { password: busyPassword });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = holderClient.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM \`User\` WHERE id = ${busy.id} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 30_000 },
    );
    // If taking the lock fails, fail now instead of waiting for the jest timeout.
    await Promise.race([
      lockTaken,
      holder.then(() => {
        throw new Error("the holder ended without taking the lock");
      }),
    ]);
    try {
      keep(
        await postJson(app, "/auth/login", { email: busy.email, password: busyPassword })
          .set("Cookie", canaryCookie)
          .set("Authorization", `Bearer ${CANARY}-busy-bearer`)
          .set("User-Agent", `${CANARY}-busy-ua`)
          .expect(503),
      );
    } finally {
      release();
      await holder;
    }
    // The warning must actually have been logged, or this proves nothing about the filter's log.
    expect(logged.join("\n")).toContain("503 lock_wait_timeout (P2010) on POST /auth/login");

    // The 500 must actually have been logged, or this test proves nothing about error logging.
    expect(logged.join("\n")).toContain("probe failure");

    // Audit rows written during this test, including their metadata, must hold no secret either.
    const auditText = JSON.stringify(
      await prisma.auditLog.findMany({
        where: { id: { gt: auditWatermark } },
        select: {
          actorType: true,
          actorId: true,
          action: true,
          targetType: true,
          targetId: true,
          metadata: true,
          ip: true,
          // userAgent is left out on purpose: the audit log records the client's User-Agent by
          // design, and this test sends a canary one on login.
        },
      }),
    );
    expect(auditText).toContain("user.password_changed");
    expect(auditText).toContain("user.created");
    expect(auditText).toContain("github.webhook_processed");
    expect(auditText).toContain("repository.connected");
    // The forced change is recorded (flag included, not redacted) without any password.
    expect(auditText).toContain('"changeRequired":true');

    for (const secret of secrets) {
      expect({ secret, inAudit: auditText.includes(secret) }).toEqual({ secret, inAudit: false });
      expect({ secret, inLogs: logged.some((line) => line.includes(secret)) }).toEqual({
        secret,
        inLogs: false,
      });
      expect({ secret, inResponses: responses.some((r) => r.includes(secret)) }).toEqual({
        secret,
        inResponses: false,
      });
    }
    // The 503 case alone waits 3 s for a lock, on top of many argon2 hashes.
  }, 20_000);
});
