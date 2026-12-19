import { createHash } from "node:crypto";
import { BadRequestException, Injectable } from "@nestjs/common";
import { z } from "zod";
import { AuditService } from "../audit/audit.service";
import type { ClientInfo } from "../common/http";
import { retryOnWriteConflict } from "../common/write-conflict";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { type ApplyEvent, EnvelopeSchema, WEBHOOK_EVENTS } from "./webhook-events";

export interface WebhookDeliveryInput {
  /** The raw body. Its signature has already been verified. */
  body: Buffer;
  /** X-GitHub-Event. Not covered by the signature. */
  event: string | undefined;
  /** X-GitHub-Delivery. Not covered by the signature. */
  deliveryId: string | undefined;
}

export interface WebhookResult {
  status: "processed" | "duplicate" | "ignored";
}

const EVENT = /^[a-z_]{1,64}$/;
const DELIVERY_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MALFORMED = "Malformed webhook payload";

/** Rolls the transaction back when the delivery was already processed. */
class DuplicateDelivery extends Error {}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    // JSON.parse errors quote the body: never pass them on.
    throw new BadRequestException(MALFORMED);
  }
}

/** Runs a zod parse; a mismatch is a 400 that says nothing about the payload. */
function validated<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    if (err instanceof z.ZodError) throw new BadRequestException(MALFORMED);
    throw err;
  }
}

/**
 * Processes verified webhooks for connected repositories.
 *
 * Replays: GitHub's signature covers only the body, so someone holding a captured delivery could
 * resend it under a new delivery id or event name. A delivery is therefore unique by id and by
 * body hash, each event's schema needs that event's own object, and events only move state
 * forward. The delivery row commits together with its effects, so a delivery that failed (5xx)
 * leaves nothing behind and can be redelivered from GitHub.
 *
 * Deliveries that change nothing for us (unhandled event or action, unknown or disabled
 * repository) are acknowledged and not recorded at all.
 */
@Injectable()
export class WebhookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async handle(delivery: WebhookDeliveryInput, client: ClientInfo): Promise<WebhookResult> {
    const { body, event, deliveryId } = delivery;
    if (!event || !EVENT.test(event) || !deliveryId || !DELIVERY_ID.test(deliveryId)) {
      throw new BadRequestException("Missing or malformed GitHub headers");
    }
    const payload = parseJson(body);
    const handler = WEBHOOK_EVENTS.get(event);
    if (!handler) return { status: "ignored" };

    const envelope = validated(() => EnvelopeSchema.parse(payload));
    if (!handler.actions.has(envelope.action) || !envelope.installation) {
      return { status: "ignored" };
    }
    const apply = validated(() => handler.prepare(payload));
    if (!apply) return { status: "ignored" };

    const installationId = envelope.installation.id;
    // Outside the transaction, so deliveries for unknown repositories never take a lock.
    const repository = await this.prisma.repository.findUnique({
      where: { githubRepoId: envelope.repository.id, installationId, disabledAt: null },
      select: { id: true },
    });
    if (!repository) return { status: "ignored" };

    const record = {
      deliveryId: deliveryId.toLowerCase(),
      bodySha256: createHash("sha256").update(body).digest("hex"),
      event,
    };
    try {
      return await retryOnWriteConflict(() =>
        this.process(repository.id, installationId, record, envelope.action, apply, client),
      );
    } catch (err) {
      if (err instanceof DuplicateDelivery) return { status: "duplicate" };
      throw err;
    }
  }

  private process(
    repositoryId: string,
    installationId: number,
    record: { deliveryId: string; bodySha256: string; event: string },
    action: string,
    apply: ApplyEvent,
    client: ClientInfo,
  ): Promise<WebhookResult> {
    return this.prisma.$transaction(async (tx) => {
      // First statement: one event at a time per repository, so the "is the stored state newer?"
      // checks can't race. It also re-checks that the repository is still connected. The locking
      // read comes before any plain read, so those see everything the previous holder committed.
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM \`Repository\`
        WHERE id = ${repositoryId} AND installationId = ${installationId} AND disabledAt IS NULL
        FOR UPDATE`;
      if (locked.length === 0) return { status: "ignored" };

      try {
        await tx.webhookDelivery.create({ data: record, select: { id: true } });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          throw new DuplicateDelivery();
        }
        throw err;
      }
      const applied = await apply(tx, repositoryId, this.audit);
      await this.audit.record(
        {
          actor: { type: "system", id: "github" },
          action: "github.webhook_processed",
          target: { type: "repository", id: repositoryId },
          metadata: { event: record.event, action, delivery: record.deliveryId, applied },
          ...client,
        },
        tx,
      );
      return { status: "processed" };
    });
  }
}
