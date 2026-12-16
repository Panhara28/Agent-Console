import { generateKeyPairSync } from "node:crypto";
import { inspect } from "node:util";
import { EnvValidationError, loadEnv } from "./env";

/** Keys are generated here, never stored. PKCS#1 is the format GitHub's download uses. */
const rsaKey = (bits: number) =>
  generateKeyPairSync("rsa", { modulusLength: bits }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  }) as string;
const base64 = (value: string) => Buffer.from(value).toString("base64");
const appKeyPem = rsaKey(2048);

const valid = {
  DATABASE_URL: "mysql://app:s3cret-value@127.0.0.1:3306/agent_console",
  WEB_ORIGIN: "http://localhost:3000",
  REDIS_URL: "redis://127.0.0.1:6379",
  GITHUB_WEBHOOK_SECRET: "unit-test-webhook-secret-0123456789",
  GITHUB_APP_ID: "12345",
  GITHUB_APP_SLUG: "agent-console-test",
  GITHUB_APP_PRIVATE_KEY_BASE64: base64(appKeyPem),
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

  describe("GITHUB_WEBHOOK_SECRET", () => {
    const production = {
      ...valid,
      NODE_ENV: "production",
      WEB_ORIGIN: "https://console.example.com",
      REDIS_URL: "redis://:pw@redis:6379",
    };

    it.each([undefined, ""])("is optional outside production (%p)", (value) => {
      const config = loadEnv({ ...valid, GITHUB_WEBHOOK_SECRET: value });
      expect(config.GITHUB_WEBHOOK_SECRET).toBeUndefined();
    });

    it.each(["short-canary", " leading-canary-0123456789", "trailing-canary-0123456789\n"])(
      "rejects %j without echoing it",
      (value) => {
        const issues = issuesOf({ ...valid, GITHUB_WEBHOOK_SECRET: value });
        expect(issues.join()).toContain("GITHUB_WEBHOOK_SECRET");
        expect(issues.join()).not.toContain("canary");
      },
    );

    it.each([undefined, "", "canary-of-only-31-characters-xx"])(
      "production refuses to start with %j",
      (value) => {
        const issues = issuesOf({ ...production, GITHUB_WEBHOOK_SECRET: value });
        expect(issues).toEqual([
          "GITHUB_WEBHOOK_SECRET: is required in production, with at least 32 characters",
        ]);
      },
    );

    it("production accepts 32 characters", () => {
      const secret = "x".repeat(32);
      expect(loadEnv({ ...production, GITHUB_WEBHOOK_SECRET: secret }).GITHUB_WEBHOOK_SECRET).toBe(
        secret,
      );
    });
  });

  describe("WORKER_API_TOKEN", () => {
    it.each([undefined, ""])("is optional: %p turns agent jobs off", (value) => {
      expect(loadEnv({ ...valid, WORKER_API_TOKEN: value }).WORKER_API_TOKEN).toBeUndefined();
    });

    it.each(["canary-of-only-31-characters-xx", `canary ${"x".repeat(32)}`])(
      "rejects %j without echoing it",
      (value) => {
        const issues = issuesOf({ ...valid, WORKER_API_TOKEN: value }).join();
        expect(issues).toContain("WORKER_API_TOKEN");
        expect(issues).not.toContain("canary");
      },
    );
  });

  describe("GITHUB_APP_*", () => {
    const { GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY_BASE64, ...without } = valid;
    const app = { GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_APP_PRIVATE_KEY_BASE64 };
    const production = {
      ...without,
      NODE_ENV: "production",
      WEB_ORIGIN: "https://console.example.com",
      REDIS_URL: "redis://:pw@redis:6379",
    };

    it("parses the App's settings and keeps the key unprintable", () => {
      const config = loadEnv(valid);
      expect(config).toMatchObject({ GITHUB_APP_ID: 12345, GITHUB_APP_SLUG: "agent-console-test" });
      expect(config.GITHUB_APP_PRIVATE_KEY_BASE64?.export({ type: "pkcs1", format: "pem" })).toBe(
        appKeyPem,
      );
      const printed = `${inspect(config, { depth: 10, showHidden: true })}${JSON.stringify(config)}`;
      expect(printed).not.toContain("PRIVATE KEY-");
      expect(printed).not.toContain(GITHUB_APP_PRIVATE_KEY_BASE64.slice(100, 140));
      expect(printed).not.toContain(appKeyPem.split("\n")[3]);
    });

    it("is optional outside production, unset or empty", () => {
      const empty = { GITHUB_APP_ID: "", GITHUB_APP_SLUG: "", GITHUB_APP_PRIVATE_KEY_BASE64: "" };
      for (const env of [without, { ...without, ...empty }]) {
        const config = loadEnv(env);
        expect(config.GITHUB_APP_ID).toBeUndefined();
        expect(config.GITHUB_APP_SLUG).toBeUndefined();
        expect(config.GITHUB_APP_PRIVATE_KEY_BASE64).toBeUndefined();
      }
    });

    it.each(Object.keys(app))("%s can't be the only one missing", (key) => {
      expect(issuesOf({ ...valid, [key]: undefined })).toEqual([
        `${key}: is required when another GITHUB_APP_ variable is set`,
      ]);
    });

    it("production requires all three", () => {
      expect(issuesOf(production)).toEqual(
        Object.keys(app).map((key) => `${key}: is required in production`),
      );
      expect(loadEnv({ ...production, ...app }).GITHUB_APP_ID).toBe(12345);
    });

    it.each([
      ["GITHUB_APP_ID", "0"],
      ["GITHUB_APP_ID", "12canary"],
      ["GITHUB_APP_ID", "1".repeat(16)],
      ["GITHUB_APP_SLUG", "Canary"],
      ["GITHUB_APP_SLUG", "canary/../x"],
      ["GITHUB_APP_PRIVATE_KEY_BASE64", "canary"],
      ["GITHUB_APP_PRIVATE_KEY_BASE64", base64("canary")],
      ["GITHUB_APP_PRIVATE_KEY_BASE64", appKeyPem],
    ])("rejects %s without echoing it (case %#)", (key, value) => {
      const issues = issuesOf({ ...valid, [key]: value });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toContain(`${key}: must be`);
      expect(issues[0]).not.toContain("canary");
      expect(issues[0]).not.toContain(value);
    });

    it("refuses a short RSA key and other key types", () => {
      const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
        type: "pkcs8",
        format: "pem",
      }) as string;
      for (const pem of [rsaKey(1024), ec]) {
        expect(issuesOf({ ...valid, GITHUB_APP_PRIVATE_KEY_BASE64: base64(pem) })).toEqual([
          "GITHUB_APP_PRIVATE_KEY_BASE64: must be an RSA key of at least 2048 bits",
        ]);
      }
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
