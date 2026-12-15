import {
  type ExecutionContext,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import type { AppConfig } from "../config/env";
import { isValidSignature, WebhookSignatureGuard } from "./webhook-signature.guard";

// The test vector from GitHub's documentation ("Validating webhook deliveries").
const SECRET = "It's a Secret to Everybody";
const BODY = Buffer.from("Hello, World!");
const SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
/** BODY signed with SECRET, as the legacy X-Hub-Signature header has it. */
const SHA1_SIGNATURE = "sha1=01dc10d0c83e72ed246219cdd91669667fe2ca59";
/** BODY signed with an empty key: what a missing secret would accept if it were treated as "". */
const EMPTY_KEY_SIGNATURE =
  "sha256=2bbcfa9524f3218c7a34b30e6936f8b1a4516cb097f1a85a1c7d98b5977ec769";

describe("isValidSignature", () => {
  it("accepts GitHub's documented example", () => {
    expect(isValidSignature(SECRET, BODY, SIGNATURE)).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["without a prefix", SIGNATURE.slice("sha256=".length)],
    ["a correct SHA-1 one", SHA1_SIGNATURE],
    ["too short", SIGNATURE.slice(0, -1)],
    ["too long", `${SIGNATURE}0`],
    ["with a trailing newline", `${SIGNATURE}\n`],
    ["not hex", `sha256=${"z".repeat(64)}`],
    ["sent twice", `${SIGNATURE}, ${SIGNATURE}`],
    ["wrong", `sha256=${"0".repeat(64)}`],
    ["wrong only in the first character", SIGNATURE.replace("sha256=7", "sha256=8")],
    ["wrong only in the last character", `${SIGNATURE.slice(0, -1)}8`],
  ])("refuses a signature that is %s", (_name, signature) => {
    expect(isValidSignature(SECRET, BODY, signature)).toBe(false);
  });

  it("refuses another body or another secret", () => {
    expect(isValidSignature(SECRET, Buffer.from("Hello, World?"), SIGNATURE)).toBe(false);
    expect(isValidSignature(`${SECRET}.`, BODY, SIGNATURE)).toBe(false);
  });
});

describe("WebhookSignatureGuard", () => {
  const context = (body: unknown, signature?: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ body, headers: { "x-hub-signature-256": signature } }),
      }),
    }) as unknown as ExecutionContext;
  const guardWith = (secret: string | undefined) =>
    new WebhookSignatureGuard({ GITHUB_WEBHOOK_SECRET: secret } as AppConfig);

  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("lets a signed raw body through", () => {
    expect(guardWith(SECRET).canActivate(context(BODY, SIGNATURE))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a string", BODY.toString()],
    ["parsed JSON", {}],
    ["no body", undefined],
  ])("refuses a body that isn't raw bytes: %s", (_name, body) => {
    expect(() => guardWith(SECRET).canActivate(context(body, SIGNATURE))).toThrow(
      UnauthorizedException,
    );
  });

  it.each([undefined, ""])(
    "answers 503 when the secret is %p, even for a body signed with an empty key",
    (secret) => {
      expect(() => guardWith(secret).canActivate(context(BODY, EMPTY_KEY_SIGNATURE))).toThrow(
        ServiceUnavailableException,
      );
    },
  );

  it("logs a flood of failures at most once a minute, with the count and nothing else", () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const guard = guardWith(SECRET);
    const fail = () => expect(() => guard.canActivate(context(BODY, "sha256=bad"))).toThrow();
    for (let i = 0; i < 50; i++) fail();
    expect(warn.mock.calls).toEqual([["Refused 1 webhook(s) with an invalid signature"]]);
    now.mockReturnValue(1_060_000);
    fail();
    expect(warn.mock.calls[1]).toEqual(["Refused 50 webhook(s) with an invalid signature"]);
  });
});
