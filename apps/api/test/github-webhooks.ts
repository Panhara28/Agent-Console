import { createHmac, randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { GITHUB_WEBHOOK_PATH } from "../src/github/webhook.constants";
import type { PrismaService } from "../src/prisma/prisma.service";
import { testConfig } from "./helpers";

/** The parts of a payload the tests change; everything else stays as GitHub sent it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- arbitrary JSON, edited by tests
export type Payload = Record<string, any>;

/** A fresh copy of a real GitHub payload (see fixtures/github/README.md). */
export function fixture(name: string): Payload {
  return JSON.parse(
    readFileSync(join(__dirname, "fixtures", "github", `${name}.json`), "utf8"),
  ) as Payload;
}

export function webhookSecret(): string {
  const secret = testConfig().GITHUB_WEBHOOK_SECRET;
  if (!secret) throw new Error("GITHUB_WEBHOOK_SECRET is not set");
  return secret;
}

export function sign(body: string | Buffer, secret = webhookSecret()): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface SendOptions {
  deliveryId?: string;
  /** Replaces the valid signature; null sends none. */
  signature?: string | null;
  path?: string;
}

/** Sends a webhook the way GitHub does: signed, with no Origin and no cookies. */
export function sendWebhook(
  app: INestApplication,
  event: string,
  payload: Payload | string,
  options: SendOptions = {},
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const signature = options.signature === undefined ? sign(body) : options.signature;
  const req = request(app.getHttpServer())
    .post(options.path ?? GITHUB_WEBHOOK_PATH)
    .set("Content-Type", "application/json")
    .set("User-Agent", "GitHub-Hookshot/044aadd")
    .set("X-GitHub-Event", event)
    .set("X-GitHub-Delivery", options.deliveryId ?? randomUUID());
  if (signature !== null) req.set("X-Hub-Signature-256", signature);
  return req.send(body);
}

export interface ConnectedRepository {
  id: string;
  githubRepoId: number;
  installationId: number;
}

/** Connects a repository with random GitHub ids, so tests never share state. */
export async function connectRepository(
  prisma: PrismaService,
  options: { disabled?: boolean } = {},
): Promise<ConnectedRepository> {
  const githubRepoId = randomInt(1, 2 ** 47);
  const installationId = randomInt(1, 2 ** 47);
  const row = await prisma.repository.create({
    data: {
      githubRepoId,
      installationId,
      owner: "Codertocat",
      name: "Hello-World",
      defaultBranch: "master",
      disabledAt: options.disabled ? new Date() : null,
    },
    select: { id: true },
  });
  return { id: row.id, githubRepoId, installationId };
}

/** Points a fixture at a connected repository, as if its App installation had sent it. */
export function from(repository: ConnectedRepository, payload: Payload): Payload {
  const original = payload.repository.id as number;
  payload.repository.id = repository.githubRepoId;
  payload.installation = { id: repository.installationId };
  for (const side of ["head", "base"]) {
    const repo = payload.pull_request?.[side]?.repo;
    if (repo?.id === original) repo.id = repository.githubRepoId;
  }
  return payload;
}
