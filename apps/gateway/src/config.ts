import { isAbsolute } from "node:path";
import { z } from "zod";

/** Thrown when the environment is invalid. The message lists keys and problems, never values. */
export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** Secrets of other components (docs/plans/phase-3.md, "No production secrets"). */
export const FORBIDDEN_SECRETS = [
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
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  // Not a subscription token (sk-ant-oat…): a gateway may not hold one.
  ANTHROPIC_API_KEY: z
    .string({ error: "is required" })
    .regex(/^sk-ant-api[\x21-\x7e]{20,}$/, "must be an Anthropic API key (sk-ant-api…)"),
  GATEWAY_CONTROL_TOKEN: z
    .string({ error: "is required" })
    .regex(/^[\x21-\x7e]{32,}$/, "must be at least 32 printable ASCII characters without spaces"),
  GATEWAY_CONTROL_SOCKET: z
    .string({ error: "is required" })
    .refine(isAbsolute, "must be the absolute path of a Unix socket"),
  GATEWAY_PORT: z.coerce.number().int().min(1).max(65535).default(4200),
});

export interface GatewayConfig {
  apiKey: string;
  controlToken: string;
  controlSocket: string;
  port: number;
}

export function loadConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  // An empty value in an environment file means "not set".
  const result = schema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")),
  );
  const issues = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    for (const key of FORBIDDEN_SECRETS) {
      if (env[key]) issues.push(`${key}: the gateway must not have it`);
    }
  }
  if (!result.success || issues.length > 0) throw new ConfigError(issues);
  return {
    apiKey: result.data.ANTHROPIC_API_KEY,
    controlToken: result.data.GATEWAY_CONTROL_TOKEN,
    controlSocket: result.data.GATEWAY_CONTROL_SOCKET,
    port: result.data.GATEWAY_PORT,
  };
}
