import { Injectable } from "@nestjs/common";
import { isLockWaitTimeout, retryOnWriteConflict } from "../common/write-conflict";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { IdempotencyInFlightException, IdempotencyKeyReusedException } from "./idempotency.errors";
import { hashRequest } from "./request-hash";

/** How long a key replays its answer. */
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 3600_000;

export interface IdempotentRequest {
  userId: string;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  /** The route template, such as "/repositories/:id/security-reviews". Never the URL. */
  route: string;
  key: string;
  /**
   * Every parameter in `route`, validated; {} when it has none. Keys are scoped to the template, so
   * a missing one would replay the answer for another resource (refused at runtime too).
   */
  params: Record<string, string>;
  /** The validated body. Only a hash is stored, but never pass a secret: see IdempotencyKey. */
  body: unknown;
}

export interface IdempotentResponse<T> {
  /** A success status: a failed request must throw, which rolls back and stores nothing. */
  status: number;
  /** Stored for IDEMPOTENCY_KEY_TTL_MS. Must not contain secrets. */
  body: T;
}

export interface IdempotentSteps<T> {
  /**
   * Runs first in the transaction, on replays too: re-check here that the user may still do this
   * (an admin can demote or disable them after the access guard ran).
   */
  authorize: (tx: Prisma.TransactionClient) => Promise<void>;
  /** The change and its audit row, all through `tx`. Can run again after a deadlock. */
  apply: (tx: Prisma.TransactionClient) => Promise<IdempotentResponse<T>>;
}

function assertParamsMatchRoute(route: string, params: Record<string, string>): void {
  const expected = [...route.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1]).sort();
  const given = Object.keys(params)
    .filter((name) => params[name] !== undefined)
    .sort();
  if (JSON.stringify(expected) !== JSON.stringify(given)) {
    throw new Error(`Idempotent request parameters don't match the route ${route}`);
  }
}

/** Another committed request holds this key. Its own class, so no other P2002 is mistaken for it. */
class KeyTaken extends Error {}

/**
 * Applies a request at most once per key. The key row commits with the change, so a request that
 * fails leaves no key behind and a retry runs it again.
 *
 * Two requests with the same key at once: the second waits on the unique index. If the first
 * commits, the second replays its answer; if it rolls back, the second runs; if it's still running
 * after LOCK_WAIT_TIMEOUT_SECONDS, the second answers 409 with Retry-After.
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  async run<T extends Prisma.InputJsonValue>(
    request: IdempotentRequest,
    steps: IdempotentSteps<T>,
  ): Promise<IdempotentResponse<T>> {
    const { userId, method, route, key } = request;
    const id = { userId, method, route, key };
    assertParamsMatchRoute(route, request.params);
    const requestHash = hashRequest({ params: request.params, body: request.body });

    for (let attempt = 1; ; attempt++) {
      try {
        return await retryOnWriteConflict(() =>
          this.prisma.$transaction((tx) => this.applyOnce(tx, id, requestHash, steps)),
        );
      } catch (err) {
        if (!(err instanceof KeyTaken)) throw err;
      }

      const now = new Date();
      const stored = await this.prisma.idempotencyKey.findUnique({
        where: { userId_method_route_key: id },
        select: {
          id: true,
          requestHash: true,
          responseStatus: true,
          responseBody: true,
          expiresAt: true,
        },
      });
      if (stored && stored.expiresAt > now) {
        if (stored.requestHash !== requestHash) throw new IdempotencyKeyReusedException();
        return { status: stored.responseStatus, body: stored.responseBody as T };
      }
      // Expired, or pruned since the insert failed: the key is free again. Once only, so requests
      // racing for it can't loop.
      if (attempt > 1) throw new IdempotencyInFlightException();
      if (stored) {
        await this.prisma.idempotencyKey.deleteMany({
          where: { id: stored.id, expiresAt: { lte: now } },
        });
      }
    }
  }

  private async applyOnce<T extends Prisma.InputJsonValue>(
    tx: Prisma.TransactionClient,
    id: { userId: string; method: string; route: string; key: string },
    requestHash: string,
    steps: IdempotentSteps<T>,
  ): Promise<IdempotentResponse<T>> {
    await steps.authorize(tx);
    const row = await this.insertKey(tx, id, requestHash);
    const response = await steps.apply(tx);
    if (response.status < 200 || response.status > 299) {
      throw new Error("An idempotent change must answer with a success status, or throw");
    }
    await tx.idempotencyKey.update({
      where: { id: row.id },
      data: { responseStatus: response.status, responseBody: response.body },
      select: { id: true },
    });
    return response;
  }

  /** Claims the key. The placeholder answer is replaced before the transaction commits. */
  private async insertKey(
    tx: Prisma.TransactionClient,
    id: { userId: string; method: string; route: string; key: string },
    requestHash: string,
  ): Promise<{ id: string }> {
    try {
      return await tx.idempotencyKey.create({
        data: {
          ...id,
          requestHash,
          responseStatus: 0,
          responseBody: {},
          expiresAt: new Date(Date.now() + IDEMPOTENCY_KEY_TTL_MS),
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new KeyTaken();
      }
      // Only this insert: a lock timeout anywhere else is ordinary contention (503).
      if (isLockWaitTimeout(err)) throw new IdempotencyInFlightException();
      throw err;
    }
  }
}
