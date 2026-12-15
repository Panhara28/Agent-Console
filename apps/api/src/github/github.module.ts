import { Module } from "@nestjs/common";
import { GITHUB_FETCH, GitHubAppClient } from "./github-app.client";
import { WebhookController } from "./webhook.controller";
import { WebhookService } from "./webhook.service";

@Module({
  controllers: [WebhookController],
  providers: [
    WebhookService,
    GitHubAppClient,
    { provide: GITHUB_FETCH, useValue: globalThis.fetch },
  ],
  exports: [GitHubAppClient],
})
export class GitHubModule {}
