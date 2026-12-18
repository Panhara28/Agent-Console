import { z } from "zod";

/** Thrown when the environment is invalid. The message lists keys and problems, never values. */
export class ConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/**
 * What the worker must never hold (docs/plans/phase-3.md, "No production secrets"). With agent
 * jobs on, the worker refuses to start when one is set, except in development: the usual cause is an .env file shared
 * with the API.
 */
export const FORBIDDEN_SECRETS = [
  "DATABASE_URL",
  "MIGRATE_DATABASE_URL",
  "MYSQL_ROOT_PASSWORD",
  "MYSQL_PASSWORD",
  "GITHUB_APP_PRIVATE_KEY_BASE64",
  "GITHUB_WEBHOOK_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GATEWAY_CONTROL_TOKEN",
] as const;

function parsedUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const jobsSchema = z.object({
  // Required, because the checks below depend on it.
  NODE_ENV: z.enum(["development", "test", "production"]),
  WORKER_API_TOKEN: z
    .string()
    .regex(/^[\x21-\x7e]{32,}$/, "must be at least 32 printable ASCII characters without spaces"),
  WORKER_API_URL: z.string({ error: "is required" }).refine((value) => {
    const url = parsedUrl(value);
    return url !== null && /^https?:$/.test(url.protocol) && url.origin === value;
  }, "must be a bare origin (http(s)://host[:port], no path or trailing slash)"),
  REDIS_URL: z
    .string({ error: "is required" })
    .refine(
      (value) => ["redis:", "rediss:"].includes(parsedUrl(value)?.protocol ?? ""),
      "must be a redis:// or rediss:// URL",
    ),
});

export interface JobsConfig {
  apiUrl: string;
  apiToken: string;
  redisUrl: string;
}

/** Null when WORKER_API_TOKEN is unset or empty: agent jobs are off, as they are in the API. */
export function loadJobsConfig(env: NodeJS.ProcessEnv): JobsConfig | null {
  if (!env.WORKER_API_TOKEN) return null;
  const result = jobsSchema.safeParse(env);
  const issues = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  if (env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    for (const key of FORBIDDEN_SECRETS) {
      if (env[key]) issues.push(`${key}: the worker must not have it`);
    }
    if (parsedUrl(env.REDIS_URL ?? "")?.password === "") {
      issues.push("REDIS_URL: must include a password outside development");
    }
  }
  if (!result.success || issues.length > 0) throw new ConfigError(issues);
  return {
    apiUrl: result.data.WORKER_API_URL,
    apiToken: result.data.WORKER_API_TOKEN,
    redisUrl: result.data.REDIS_URL,
  };
}

export interface BrokerConfig {
  url: string;
  token: string;
  ca?: Buffer;
}

const brokerSchema = z.object({
  BROKER_URL: z.string().refine((value) => {
    const url = parsedUrl(value);
    return url !== null && /^https?:$/.test(url.protocol) && url.origin === value;
  }, "must be a bare origin (http(s)://host[:port], no path or trailing slash)"),
  BROKER_TOKEN: z
    .string({ error: "is required" })
    .regex(/^[\x21-\x7e]{32,}$/, "must be at least 32 printable ASCII characters without spaces"),
  BROKER_CA_FILE: z.string().optional(),
});

/**
 * Null when BROKER_URL is unset or empty: there is no sandbox, so no job is taken from the queue.
 * Outside development the broker must be reached over HTTPS with our private CA.
 */
export function loadBrokerConfig(
  env: NodeJS.ProcessEnv,
  readCa: (path: string) => Buffer,
): BrokerConfig | null {
  if (!env.BROKER_URL) return null;
  const result = brokerSchema.safeParse(
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")),
  );
  const issues = result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  if (result.success && env.NODE_ENV !== "development" && env.NODE_ENV !== "test") {
    if (!result.data.BROKER_URL.startsWith("https://")) {
      issues.push("BROKER_URL: must be https:// outside development");
    }
    if (!result.data.BROKER_CA_FILE) issues.push("BROKER_CA_FILE: required outside development");
  }
  if (!result.success || issues.length > 0) throw new ConfigError(issues);
  const { BROKER_URL, BROKER_TOKEN, BROKER_CA_FILE } = result.data;
  let ca: Buffer | undefined;
  if (BROKER_CA_FILE) {
    try {
      ca = readCa(BROKER_CA_FILE);
    } catch {
      throw new ConfigError(["BROKER_CA_FILE: can't be read"]);
    }
  }
  return { url: BROKER_URL, token: BROKER_TOKEN, ...(ca ? { ca } : {}) };
}
