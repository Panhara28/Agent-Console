import { Body, Controller, HttpCode, HttpStatus, Post, Req, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { Audited, Public, SkipCsrf } from "../access/access.decorators";
import { clientInfo, headerValue, type HttpRequest } from "../common/http";
import { ZodValidationPipe } from "../common/zod-validation.pipe";
import { WebhookSignatureGuard } from "./webhook-signature.guard";
import { type WebhookResult, WebhookService } from "./webhook.service";

/** The guard has already refused anything else; the payload itself is validated per event. */
const RawBodySchema = z.custom<Buffer>((value) => Buffer.isBuffer(value));

/** Receives GitHub App webhooks. GitHub signs them, so there is no session, cookie or Origin. */
@Controller("webhooks")
export class WebhookController {
  constructor(private readonly webhooks: WebhookService) {}

  @Public()
  @SkipCsrf()
  @UseGuards(WebhookSignatureGuard)
  @Audited("github.webhook_processed")
  @Post("github")
  @HttpCode(HttpStatus.OK)
  receive(
    @Body(new ZodValidationPipe(RawBodySchema)) body: Buffer,
    @Req() req: HttpRequest,
  ): Promise<WebhookResult> {
    return this.webhooks.handle(
      {
        body,
        event: headerValue(req, "x-github-event"),
        deliveryId: headerValue(req, "x-github-delivery"),
      },
      clientInfo(req),
    );
  }
}
