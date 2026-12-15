/** The one path whose body is kept raw, so its signature can be checked byte for byte. */
export const GITHUB_WEBHOOK_PATH = "/webhooks/github";

/** GitHub sends up to 25 MB, but the four events we handle are far smaller. Larger: 413. */
export const WEBHOOK_BODY_LIMIT = "1mb";

/**
 * Selects the requests whose body the raw parser reads: POST to exactly GITHUB_WEBHOOK_PATH, with
 * any Content-Type. Express also routes other spellings (case, a trailing slash) to the handler,
 * but those bodies go to the JSON parser, so WebhookSignatureGuard sees no raw body and refuses.
 */
export function isWebhookRequest(req: { method?: string; url?: string }): boolean {
  return req.method === "POST" && req.url?.split("?", 1)[0] === GITHUB_WEBHOOK_PATH;
}
