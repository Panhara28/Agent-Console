import { ConfigError, FORBIDDEN_SECRETS, loadJobsConfig } from "./config.js";

const valid = {
  NODE_ENV: "test",
  WORKER_API_TOKEN: "unit-test-worker-token-0123456789ab",
  WORKER_API_URL: "http://api:4000",
  REDIS_URL: "redis://:pw@redis:6379",
};

function issuesOf(env: NodeJS.ProcessEnv): string {
  try {
    loadJobsConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.message;
    throw err;
  }
  return "";
}

describe("loadJobsConfig", () => {
  it("is null without a worker token, whatever else is set", () => {
    expect(loadJobsConfig({})).toBeNull();
    expect(loadJobsConfig({ ...valid, WORKER_API_TOKEN: "" })).toBeNull();
  });

  it("reads a valid environment", () => {
    expect(loadJobsConfig(valid)).toEqual({
      apiUrl: valid.WORKER_API_URL,
      apiToken: valid.WORKER_API_TOKEN,
      redisUrl: valid.REDIS_URL,
    });
  });

  it.each([
    ["WORKER_API_TOKEN", "too-short-canary"],
    ["WORKER_API_TOKEN", `${"x".repeat(40)} canary`],
    ["WORKER_API_URL", "ftp://canary"],
    ["WORKER_API_URL", "http://api:4000/canary"],
    ["WORKER_API_URL", "http://user:canary@api:4000"],
    ["REDIS_URL", "http://canary"],
  ])("refuses a bad %s without repeating it", (key, value) => {
    const message = issuesOf({ ...valid, [key]: value });
    expect(message).toContain(`${key}: must be`);
    expect(message).not.toContain("canary");
  });

  it("names missing variables", () => {
    const message = issuesOf({ WORKER_API_TOKEN: valid.WORKER_API_TOKEN });
    expect(message).toContain("NODE_ENV: ");
    expect(message).toContain("WORKER_API_URL: is required");
    expect(message).toContain("REDIS_URL: is required");
  });

  it.each(FORBIDDEN_SECRETS)("refuses %s in production", (key) => {
    const message = issuesOf({ ...valid, NODE_ENV: "production", [key]: "canary" });
    expect(message).toContain(`${key}: the worker must not have it`);
    expect(message).not.toContain("canary");
    expect(loadJobsConfig({ ...valid, NODE_ENV: "production", [key]: "" })).not.toBeNull();
  });

  it("refuses secrets too when NODE_ENV is missing", () => {
    const message = issuesOf({ ...valid, NODE_ENV: undefined, DATABASE_URL: "canary" });
    expect(message).toContain("NODE_ENV: ");
    expect(message).toContain("DATABASE_URL: the worker must not have it");
  });

  it("needs a Redis password in production", () => {
    const env = { ...valid, REDIS_URL: "redis://redis:6379" };
    expect(loadJobsConfig(env)).not.toBeNull();
    expect(issuesOf({ ...env, NODE_ENV: "production" })).toContain("must include a password");
  });
});
