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
