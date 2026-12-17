import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { SandboxSettings } from "./policy.js";

/** Thrown when the environment is invalid. The message lists keys and problems, never values. */
export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** Secrets of other components (docs/plans/phase-3.md, "No production secrets"). */
export const FORBIDDEN_SECRETS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "DATABASE_URL",
  "MIGRATE_DATABASE_URL",
  "MYSQL_ROOT_PASSWORD",
  "MYSQL_PASSWORD",
  "REDIS_URL",
  "JWT_ACCESS_SECRET",
  "JWT_REFRESH_SECRET",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
  "GITHUB_WEBHOOK_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "WORKER_API_TOKEN",
] as const;

const token = z
  .string({ error: "is required" })
  .regex(/^[\x21-\x7e]{32,}$/, "must be at least 32 printable ASCII characters without spaces");
const path = z.string().refine(isAbsolute, "must be an absolute path");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  BROKER_TOKEN: token,
  BROKER_PORT: z.coerce.number().int().min(1).max(65535).default(4300),
  BROKER_TLS_CERT: path.optional(),
  BROKER_TLS_KEY: path.optional(),
  GATEWAY_CONTROL_TOKEN: token,
  GATEWAY_CONTROL_SOCKET: path,
  GATEWAY_CONTAINER: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  SANDBOX_IMAGE: z
    .string()
    .regex(/^[a-z0-9./:_-]+(@sha256:[0-9a-f]{64})?$/, "must be an image name"),
  SANDBOX_RUNTIME: z.enum(["runsc", "runc"]).default("runsc"),
});

export interface BrokerConfig {
  token: string;
  port: number;
  tls?: { cert: Buffer; key: Buffer };
  gatewayToken: string;
  gatewaySocket: string;
  gatewayContainer: string;
  sandbox: SandboxSettings;
}

export function loadConfig(env: NodeJS.ProcessEnv): BrokerConfig {
  const result = schema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")),
  );
  const issues = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  const production = env.NODE_ENV !== "development" && env.NODE_ENV !== "test";
  if (production) {
    for (const key of FORBIDDEN_SECRETS) {
      if (env[key]) issues.push(`${key}: the broker must not have it`);
    }
    if (result.success) {
      const data = result.data;
      if (!data.BROKER_TLS_CERT || !data.BROKER_TLS_KEY) {
        issues.push("BROKER_TLS_CERT, BROKER_TLS_KEY: required outside development");
      }
      if (data.SANDBOX_RUNTIME !== "runsc") issues.push("SANDBOX_RUNTIME: must be runsc");
      if (!data.SANDBOX_IMAGE.includes("@sha256:")) {
        issues.push("SANDBOX_IMAGE: must be pinned by digest");
      }
    }
  }
  if (!result.success || issues.length > 0) throw new ConfigError(issues);
  const data = result.data;
  return {
    token: data.BROKER_TOKEN,
    port: data.BROKER_PORT,
    ...(data.BROKER_TLS_CERT && data.BROKER_TLS_KEY
      ? {
          tls: { cert: readFileSync(data.BROKER_TLS_CERT), key: readFileSync(data.BROKER_TLS_KEY) },
        }
      : {}),
    gatewayToken: data.GATEWAY_CONTROL_TOKEN,
    gatewaySocket: data.GATEWAY_CONTROL_SOCKET,
    gatewayContainer: data.GATEWAY_CONTAINER,
    sandbox: { image: data.SANDBOX_IMAGE, runtime: data.SANDBOX_RUNTIME },
  };
}
