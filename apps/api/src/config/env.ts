import { createPrivateKey, type KeyObject } from "node:crypto";
import { z } from "zod";

/** Thrown when the environment is invalid. The message lists keys and problems, never values. */
export class EnvValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "EnvValidationError";
  }
}

const NAMED_PROXY_RANGES = new Set(["loopback", "linklocal", "uniquelocal"]);
// IPv4/IPv6 address, optionally with a CIDR suffix. Deliberately loose: Express validates the rest.
const IP_OR_CIDR = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/;
const MIN_PREFIX = 8;
const MAX_PROXY_HOPS = 3;

/**
 * Express "trust proxy": false (default), a hop count, or a comma-separated list of proxy
 * addresses, CIDRs or named ranges. `true` is refused because it trusts any client-supplied
 * X-Forwarded-For header, which would let clients spoof their IP in rate limits and audit rows.
 */
const trustProxySchema = z
  .string()
  .trim()
  .default("false")
  .transform((value, ctx): false | number | string[] => {
    if (value === "false" || value === "") return false;
    const fail = () => {
      ctx.addIssue({
        code: "custom",
        message: `must be false, a hop count from 1 to ${MAX_PROXY_HOPS}, or a comma-separated list of proxy IPs/CIDRs (no true, no /0 to /7 ranges)`,
      });
      return z.NEVER;
    };
    if (/^\d+$/.test(value)) {
      const hops = Number(value);
      return hops >= 1 && hops <= MAX_PROXY_HOPS ? hops : fail();
    }
    const entries = value.split(",").map((e) => e.trim());
    const valid = entries.every((e) => {
      if (NAMED_PROXY_RANGES.has(e)) return true;
      const match = IP_OR_CIDR.exec(e);
      // A very short prefix (0.0.0.0/0, ::/0, 10.0.0.0/4...) trusts practically everyone.
      return match !== null && (match[1] === undefined || Number(match[1].slice(1)) >= MIN_PREFIX);
    });
    return value === "true" || !valid ? fail() : entries;
  });

const webOriginSchema = z
  .string()
  .min(1, "is required")
  .transform((value, ctx): string[] => {
    const origins = value
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    for (const origin of origins) {
      let parsed: URL;
      try {
        parsed = new URL(origin);
      } catch {
        ctx.addIssue({ code: "custom", message: "every entry must be an absolute origin URL" });
        return z.NEVER;
      }
      if (parsed.origin !== origin) {
        ctx.addIssue({
          code: "custom",
          message:
            "every entry must be a bare origin (scheme://host[:port], no path or trailing slash)",
        });
        return z.NEVER;
      }
    }
    if (origins.length === 0) {
      ctx.addIssue({ code: "custom", message: "is required" });
      return z.NEVER;
    }
    return origins;
  });

const redisUrlSchema = z
  .string()
  .min(1, "is required")
  .refine((v) => {
    try {
      return ["redis:", "rediss:"].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, "must be a redis:// or rediss:// URL");

/** GitHub recommends a high-entropy secret; production refuses short ones. */
const MIN_WEBHOOK_SECRET = 16;
const MIN_WEBHOOK_SECRET_PRODUCTION = 32;

/** Unset (or empty) means webhooks are off: the endpoint answers 503. Required in production. */
const webhookSecretSchema = z
  .string()
  .optional()
  .transform((value) => (value === "" ? undefined : value))
  .refine(
    (value) => value === undefined || value.length >= MIN_WEBHOOK_SECRET,
    `must be at least ${MIN_WEBHOOK_SECRET} characters`,
  )
  .refine(
    (value) => value === undefined || value === value.trim(),
    "must not start or end with whitespace",
  );

const MIN_WORKER_TOKEN = 32;

/**
 * The secret the worker sends to the /internal routes. Unset (or empty) means agent jobs are off:
 * starting a review and every /internal route answer 503. Not required in production, because
 * jobs stay off until the sandbox is approved (docs/plans/phase-3.md, PR 3e).
 */
const workerTokenSchema = z
  .string()
  .optional()
  .transform((value) => (value === "" ? undefined : value))
  .refine(
    (value) => value === undefined || /^[\x21-\x7e]+$/.test(value),
    "must be printable ASCII without spaces",
  )
  .refine(
    (value) => value === undefined || value.length >= MIN_WORKER_TOKEN,
    `must be at least ${MIN_WORKER_TOKEN} characters`,
  );

/** An optional variable: an empty string (as in a copied example file) counts as unset. */
const optionalString = z
  .string()
  .optional()
  .transform((value) => (value === "" ? undefined : value));

const MIN_APP_KEY_BITS = 2048;

/**
 * The App's private key: base64 of the whole PEM file GitHub generates. Kept as a KeyObject, which
 * prints and serialises without the key. Problems never quote the value or OpenSSL's message.
 */
const appPrivateKeySchema = optionalString.transform((value, ctx): KeyObject | undefined => {
  if (value === undefined) return undefined;
  const fail = (message: string) => {
    ctx.addIssue({ code: "custom", message });
    return z.NEVER;
  };
  let key: KeyObject;
  try {
    key = createPrivateKey(Buffer.from(value, "base64"));
  } catch {
    return fail("must be the base64 of an unencrypted PEM private key");
  }
  if (
    key.asymmetricKeyType !== "rsa" ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_APP_KEY_BITS
  ) {
    return fail(`must be an RSA key of at least ${MIN_APP_KEY_BITS} bits`);
  }
  return key;
});

/** All three, or none: without them connecting a repository answers 503. */
const GITHUB_APP_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
] as const;

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z
      .string()
      .min(1, "is required")
      .refine((v) => /^(mysql|mariadb):\/\//.test(v), "must be a mysql:// or mariadb:// URL"),
    WEB_ORIGIN: webOriginSchema,
    TRUST_PROXY: trustProxySchema,
    REDIS_URL: redisUrlSchema,
    GITHUB_WEBHOOK_SECRET: webhookSecretSchema,
    WORKER_API_TOKEN: workerTokenSchema,
    /**
     * The person who asked for a plan can't approve it. Turn off only for a team of one: the audit
     * row of such an approval says so.
     */
    APPROVAL_SEPARATION_OF_DUTIES: z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
    GITHUB_APP_ID: optionalString.pipe(
      z
        .string()
        .regex(/^[1-9][0-9]{0,14}$/, "must be the App's numeric id")
        .transform(Number)
        .optional(),
    ),
    GITHUB_APP_SLUG: optionalString.pipe(
      z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,99}$/, "must be the name in the App's github.com/apps/ URL")
        .optional(),
    ),
    GITHUB_APP_PRIVATE_KEY_BASE64: appPrivateKeySchema,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === "production" && env.WEB_ORIGIN.some((o) => !o.startsWith("https://"))) {
      ctx.addIssue({
        code: "custom",
        path: ["WEB_ORIGIN"],
        message: "must use https:// in production",
      });
    }
    if (env.NODE_ENV === "production" && new URL(env.REDIS_URL).password === "") {
      ctx.addIssue({
        code: "custom",
        path: ["REDIS_URL"],
        message: "must include a password in production",
      });
    }
    if (
      env.NODE_ENV === "production" &&
      (env.GITHUB_WEBHOOK_SECRET?.length ?? 0) < MIN_WEBHOOK_SECRET_PRODUCTION
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["GITHUB_WEBHOOK_SECRET"],
        message: `is required in production, with at least ${MIN_WEBHOOK_SECRET_PRODUCTION} characters`,
      });
    }
    const missing = GITHUB_APP_KEYS.filter((key) => env[key] === undefined);
    const production = env.NODE_ENV === "production";
    if (production || missing.length < GITHUB_APP_KEYS.length) {
      for (const key of missing) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: production
            ? "is required in production"
            : "is required when another GITHUB_APP_ variable is set",
        });
      }
    }
  });

export type AppConfig = z.infer<typeof envSchema>;

/** Parses and validates the environment once at startup. Fails fast; never echoes values. */
export function loadEnv(source: NodeJS.ProcessEnv): AppConfig {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    );
  }
  return result.data;
}
