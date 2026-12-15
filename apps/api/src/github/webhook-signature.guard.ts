import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { headerValue, type HttpRequest } from "../common/http";
import { APP_CONFIG } from "../config/config.module";
import type { AppConfig } from "../config/env";

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
const FAILURE_LOG_INTERVAL_MS = 60_000;

/** Checks an X-Hub-Signature-256 header against the raw body, in constant time. */
export function isValidSignature(
  secret: string,
  body: Buffer,
  signatureHeader: string | undefined,
): boolean {
  const hex = signatureHeader === undefined ? undefined : SIGNATURE.exec(signatureHeader)?.[1];
  if (hex === undefined) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  // Both are always 32 bytes (the regex fixes the length), as timingSafeEqual requires.
  return timingSafeEqual(expected, Buffer.from(hex, "hex"));
}

/**
 * Authenticates a GitHub webhook by its HMAC signature. This is what allows a route to carry
 * @SkipCsrf(): the route scan (route-rules.ts) refuses that marker on any handler without this
 * guard. It runs before pipes, so nothing parses the body until the signature is verified.
 *
 * A failure answers 401 and isn't audited: anyone can send one, so it must not be able to fill
 * the append-only table. For the same reason it is logged at most once a minute, with a count.
 */
@Injectable()
export class WebhookSignatureGuard implements CanActivate {
  private readonly logger = new Logger("GitHubWebhook");
  private unloggedFailures = 0;
  private lastFailureLogAt = -Infinity;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.config.GITHUB_WEBHOOK_SECRET;
    // Empty counts as missing: anyone can sign with an empty key. (loadEnv already drops "".)
    if (!secret) {
      throw new ServiceUnavailableException("GitHub webhooks are not configured");
    }
    const request = context.switchToHttp().getRequest<HttpRequest & { body?: unknown }>();
    const body = request.body;
    const signature = headerValue(request, "x-hub-signature-256");
    if (!Buffer.isBuffer(body) || !isValidSignature(secret, body, signature)) {
      this.noteFailure();
      throw new UnauthorizedException("Invalid webhook signature");
    }
    return true;
  }

  private noteFailure(): void {
    this.unloggedFailures++;
    const now = Date.now();
    if (now - this.lastFailureLogAt < FAILURE_LOG_INTERVAL_MS) return;
    this.logger.warn(`Refused ${this.unloggedFailures} webhook(s) with an invalid signature`);
    this.lastFailureLogAt = now;
    this.unloggedFailures = 0;
  }
}
