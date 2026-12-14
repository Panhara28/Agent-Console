import { EnvValidationError, loadEnv } from "./env";

const valid = {
  DATABASE_URL: "mysql://app:s3cret-value@127.0.0.1:3306/agent_console",
  WEB_ORIGIN: "http://localhost:3000",
  REDIS_URL: "redis://127.0.0.1:6379",
};

function issuesOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadEnv(env);
  } catch (err) {
    expect(err).toBeInstanceOf(EnvValidationError);
    return (err as EnvValidationError).issues;
  }
  throw new Error("expected loadEnv to throw");
}

describe("loadEnv", () => {
  it("applies defaults", () => {
    const config = loadEnv(valid);
    expect(config).toMatchObject({
      NODE_ENV: "development",
      API_PORT: 4000,
      WEB_ORIGIN: ["http://localhost:3000"],
      TRUST_PROXY: false,
    });
  });

  it("parses a comma-separated WEB_ORIGIN list", () => {
    const config = loadEnv({
      ...valid,
      WEB_ORIGIN: "https://console.example.com, http://localhost:3000",
    });
    expect(config.WEB_ORIGIN).toEqual(["https://console.example.com", "http://localhost:3000"]);
  });

  it.each([
    "http://localhost:3000/",
    "https://console.example.com/login",
    "console.example.com",
    " , ",
  ])("rejects WEB_ORIGIN %p", (origin) => {
    expect(issuesOf({ ...valid, WEB_ORIGIN: origin }).join()).toContain("WEB_ORIGIN");
  });

  it("requires https origins in production", () => {
    const redisWithPassword = "redis://:pw@redis:6379";
    expect(issuesOf({ ...valid, NODE_ENV: "production", REDIS_URL: redisWithPassword })).toEqual([
      "WEB_ORIGIN: must use https:// in production",
    ]);
    expect(
      loadEnv({
        ...valid,
        NODE_ENV: "production",
        WEB_ORIGIN: "https://console.example.com",
        REDIS_URL: redisWithPassword,
      }).NODE_ENV,
    ).toBe("production");
  });

  it("reports every missing or invalid key", () => {
    const issues = issuesOf({ API_PORT: "99999", NODE_ENV: "staging" });
    const keys = issues.map((i) => i.split(":")[0]);
    expect(keys).toEqual(
      expect.arrayContaining(["NODE_ENV", "API_PORT", "DATABASE_URL", "WEB_ORIGIN", "REDIS_URL"]),
    );
  });

  it("rejects non-MySQL database URLs without echoing secret values", () => {
    const issues = issuesOf({ ...valid, DATABASE_URL: "postgres://u:hunter2-secret@h/db" });
    expect(issues).toEqual(["DATABASE_URL: must be a mysql:// or mariadb:// URL"]);
    expect(issues.join()).not.toContain("hunter2-secret");
  });

  describe("REDIS_URL", () => {
    it.each([
      "redis://127.0.0.1:6379",
      "redis://:pw@redis:6379/0",
      "rediss://:pw@cache.example.com",
    ])("accepts %p", (url) => {
      expect(loadEnv({ ...valid, REDIS_URL: url }).REDIS_URL).toBe(url);
    });

    it.each(["", "http://redis:6379", "127.0.0.1:6379", "not a url"])("rejects %p", (url) => {
      expect(issuesOf({ ...valid, REDIS_URL: url }).join()).toContain("REDIS_URL");
    });

    it("requires a password in production, without echoing the URL", () => {
      const issues = issuesOf({
        ...valid,
        NODE_ENV: "production",
        WEB_ORIGIN: "https://console.example.com",
        REDIS_URL: "redis://redis-host-canary:6379",
      });
      expect(issues).toEqual(["REDIS_URL: must include a password in production"]);
      expect(issues.join()).not.toContain("canary");
    });
  });

  describe("TRUST_PROXY", () => {
    it.each([
      ["false", false],
      ["1", 1],
      ["loopback", ["loopback"]],
      ["172.18.0.1, 10.0.0.0/8", ["172.18.0.1", "10.0.0.0/8"]],
    ])("parses %p", (value, expected) => {
      expect(loadEnv({ ...valid, TRUST_PROXY: value }).TRUST_PROXY).toEqual(expected);
    });

    it.each([
      "true",
      "everyone",
      "10.0.0.1; rm -rf /",
      "0.0.0.0/0",
      "::/0",
      "10.0.0.0/4",
      "0",
      "4",
      "100",
    ])("rejects %p", (value) => {
      expect(issuesOf({ ...valid, TRUST_PROXY: value }).join()).toContain("TRUST_PROXY");
    });
  });
});
