import { BadRequestException, Injectable } from "@nestjs/common";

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

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    // JSON.parse errors quote the body: never pass them on.
    throw new BadRequestException("Malformed webhook payload");
  }
}

@Injectable()
export class WebhookService {
  async handle(delivery: WebhookDeliveryInput): Promise<WebhookResult> {
    const { event, deliveryId } = delivery;
    if (!event || !EVENT.test(event) || !deliveryId || !DELIVERY_ID.test(deliveryId)) {
      throw new BadRequestException("Missing or malformed GitHub headers");
    }
    parseJson(delivery.body);
    return { status: "ignored" };
  }
}
