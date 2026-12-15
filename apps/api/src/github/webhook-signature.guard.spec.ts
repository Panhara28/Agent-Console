import { createHmac } from "node:crypto";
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

describe("isValidSignature", () => {
  it("accepts GitHub's documented example", () => {
    expect(isValidSignature(SECRET, BODY, SIGNATURE)).toBe(true);
  });

  const sha1 = `sha1=${createHmac("sha1", SECRET).update(BODY).digest("hex")}`;
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["without a prefix", SIGNATURE.slice("sha256=".length)],
    ["SHA-1", sha1],
    ["too short", SIGNATURE.slice(0, -1)],
    ["too long", `${SIGNATURE}0`],
    ["with a trailing newline", `${SIGNATURE}\n`],
    ["not hex", `sha256=${"z".repeat(64)}`],
    ["sent twice", `${SIGNATURE}, ${SIGNATURE}`],
    ["wrong", `sha256=${"0".repeat(64)}`],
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

  it("answers 503 when no secret is configured, even for a signature made with an empty one", () => {
    const signature = `sha256=${createHmac("sha256", "").update(BODY).digest("hex")}`;
    expect(() => guardWith(undefined).canActivate(context(BODY, signature))).toThrow(
      ServiceUnavailableException,
    );
  });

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
