import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import {
  FindingPageSchema,
  FindingSchema,
  IGNORE_REASON_MAX_LENGTH,
  type Role,
} from "@agent-console/shared";
import request from "supertest";
import { PrismaService } from "../src/prisma/prisma.service";
import { FakeGitHub } from "./fake-github";
import { asWorker, createTestApp, postJson, signedInUser } from "./helpers";
import { finding, startedJob, succeeded } from "./jobs";

describe("findings", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const github = new FakeGitHub();

  beforeAll(async () => {
    app = await createTestApp([], { githubFetch: github.fetch });
    prisma = app.get(PrismaService);
  });
  afterAll(async () => {
    await app.close();
  });

  const signedIn = async (role: Role) => signedInUser(prisma, role);
  const get = (path: string, cookie: string) =>
    request(app.getHttpServer()).get(path).set("Cookie", cookie);
  const ignore = (id: string, cookie: string, body: object = { reason: "Accepted: test only" }) =>
    postJson(app, `/findings/${id}/ignore`, body, cookie);

  /** A finished review with a high and then a low finding. */
  async function reviewed() {
    const { run, jobId, leaseId } = await startedJob(app, github);
    const events = [finding(1), finding(2, { severity: "low", line: 99 }), succeeded(3)];
    await asWorker(app, `/internal/jobs/${jobId}/events`, { leaseId, events }).expect(200);
    const rows = await prisma.finding.findMany({
      where: { runId: run.id },
      orderBy: { id: "asc" },
      select: { id: true },
    });
    const [high, low] = rows.map((row) => row.id);
    if (!high || !low) throw new Error("the review saved no findings");
    return { run, high, low };
  }

  it("lists across runs, newest first, with filters and paging", async () => {
    const first = await reviewed();
    const second = await reviewed();
    const { cookie } = await signedIn("viewer");
    const page = async (query: string) =>
      FindingPageSchema.parse((await get(`/findings?${query}`, cookie).expect(200)).body);

    const all = await page("limit=100");
    const ids = all.items.map((row) => row.id);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(ids).toEqual(expect.arrayContaining([first.high, first.low, second.high, second.low]));

    const repository = await page(`repositoryId=${first.run.repositoryId}`);
    expect(repository.items.map((row) => row.id)).toEqual([first.low, first.high]);
    expect(repository.items[0]).toMatchObject({ repositoryId: first.run.repositoryId });
    expect((await page(`runId=${second.run.id}&severity=low`)).items).toHaveLength(1);
    expect((await page(`runId=${second.run.id}&status=ignored`)).items).toEqual([]);

    const head = await page(`runId=${first.run.id}&limit=1`);
    const tail = await page(`runId=${first.run.id}&limit=1&cursor=${head.nextCursor}`);
    expect([head.items[0]?.id, tail.items[0]?.id]).toEqual([first.low, first.high]);
    expect(tail.nextCursor).toBeNull();

    await get("/findings?owner=x", cookie).expect(400);
    await request(app.getHttpServer()).get("/findings").expect(401);
  });

  it("reads one finding", async () => {
    const { high, run } = await reviewed();
    const { cookie } = await signedIn("viewer");
    const res = await get(`/findings/${high}`, cookie).expect(200);
    expect(FindingSchema.parse(res.body)).toMatchObject({ id: high, runId: run.id });
    await get(`/findings/${randomUUID()}`, cookie).expect(404);
    await get("/findings/not-an-id", cookie).expect(400);
  });

  it("lets only approvers and admins ignore, once, and records why", async () => {
    const { high, low, run } = await reviewed();
    for (const role of ["viewer", "operator"] as const) {
      await ignore(high, (await signedIn(role)).cookie).expect(403);
    }
    const approver = await signedIn("approver");
    const res = await ignore(high, approver.cookie, {
      reason: "  Only reachable in tests  ",
    }).expect(200);
    expect(FindingSchema.parse(res.body)).toMatchObject({ id: high, status: "ignored" });
    await ignore(high, approver.cookie).expect(409);
    await ignore(low, (await signedIn("admin")).cookie).expect(200);

    const rows = await prisma.auditLog.findMany({
      where: { action: "finding.ignored", targetId: high },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorId: approver.userId, targetType: "finding" });
    expect(rows[0]?.metadata).toEqual({
      reason: "Only reachable in tests",
      repositoryId: run.repositoryId,
      runId: run.id,
    });
  });

  it("records only one reason when two requests race", async () => {
    const { high } = await reviewed();
    const one = await signedIn("approver");
    const two = await signedIn("approver");
    const results = await Promise.all([ignore(high, one.cookie), ignore(high, two.cookie)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await prisma.auditLog.count({ where: { targetId: high } })).toBe(1);
  });

  it("refuses a bad reason, an unknown finding and a foreign origin", async () => {
    const { high } = await reviewed();
    const { cookie } = await signedIn("approver");
    const bad = [
      {},
      { reason: "too short" },
      { reason: "          " },
      { reason: "x".repeat(IGNORE_REASON_MAX_LENGTH + 1) },
      { reason: `null\u0000byte in the reason` },
      { reason: "long enough reason", status: "fixed" },
    ];
    for (const body of bad) await ignore(high, cookie, body).expect(400);
    await ignore(randomUUID(), cookie).expect(404);
    await ignore(high, cookie).set("Origin", "https://evil.example").expect(403);
    expect(await prisma.finding.findUnique({ where: { id: high } })).toMatchObject({
      status: "open",
    });
  });

  it("keeps the longest reason whole in the audit log", async () => {
    const { high } = await reviewed();
    const { cookie } = await signedIn("approver");
    // Khmer letters take three bytes each, the most per character that the schema counts.
    const reason = "ក".repeat(IGNORE_REASON_MAX_LENGTH);
    await ignore(high, cookie, { reason }).expect(200);
    const row = await prisma.auditLog.findFirstOrThrow({ where: { targetId: high } });
    expect(row.metadata).toMatchObject({ reason });
  });
});
