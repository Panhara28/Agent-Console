import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, FORBIDDEN_SECRETS, loadConfig } from "./config.js";

const dir = mkdtempSync(join(tmpdir(), "broker-config-"));
writeFileSync(join(dir, "cert.pem"), "cert");
writeFileSync(join(dir, "key.pem"), "key");
const env = {
  NODE_ENV: "production",
  BROKER_TOKEN: "b".repeat(40),
  BROKER_TLS_CERT: join(dir, "cert.pem"),
  BROKER_TLS_KEY: join(dir, "key.pem"),
  GATEWAY_CONTROL_TOKEN: "g".repeat(40),
  GATEWAY_CONTROL_SOCKET: "/run/gateway/control.sock",
  GATEWAY_CONTAINER: "agent-console-gateway-1",
  SANDBOX_IMAGE: `ghcr.io/owner/repo/sandbox@sha256:${"a".repeat(64)}`,
};

describe("loadConfig", () => {
  it("reads a production configuration", () => {
    expect(loadConfig(env)).toMatchObject({
      port: 4300,
      tls: { cert: Buffer.from("cert"), key: Buffer.from("key") },
      sandbox: { runtime: "runsc" },
    });
  });

  it.each([
    ["without TLS", { BROKER_TLS_CERT: "" }, "BROKER_TLS_CERT"],
    ["with runc", { SANDBOX_RUNTIME: "runc" }, "SANDBOX_RUNTIME"],
    ["with an image tag", { SANDBOX_IMAGE: "ghcr.io/owner/repo/sandbox:latest" }, "digest"],
    ["with a short token", { BROKER_TOKEN: "short" }, "BROKER_TOKEN"],
    ["with an odd container name", { GATEWAY_CONTAINER: "--privileged" }, "GATEWAY_CONTAINER"],
  ])("refuses production %s", (_, change, key) => {
    expect(() => loadConfig({ ...env, ...change })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, ...change })).toThrow(key);
  });

  it("allows runc, tags and no TLS in development", () => {
    const dev = {
      ...env,
      NODE_ENV: "development",
      SANDBOX_RUNTIME: "runc",
      SANDBOX_IMAGE: "sandbox:dev",
      BROKER_TLS_CERT: "",
    };
    expect(loadConfig(dev)).not.toHaveProperty("tls");
  });

  it("refuses the secrets of other components", () => {
    for (const key of FORBIDDEN_SECRETS)
      expect(() => loadConfig({ ...env, [key]: "x" })).toThrow(key);
  });
});
