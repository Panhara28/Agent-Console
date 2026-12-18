import { ConfigError, FORBIDDEN_SECRETS, loadConfig } from "./config.js";
import { API_KEY } from "./test-support.js";

const env = {
  NODE_ENV: "production",
  ANTHROPIC_API_KEY: API_KEY,
  GATEWAY_CONTROL_TOKEN: "c".repeat(32),
  GATEWAY_CONTROL_SOCKET: "/run/gateway/control.sock",
} as const;

describe("loadConfig", () => {
  it("reads the settings, and uses the default port for an empty one", () => {
    expect(loadConfig({ ...env, GATEWAY_PORT: "" })).toEqual({
      apiKey: API_KEY,
      controlToken: "c".repeat(32),
      controlSocket: "/run/gateway/control.sock",
      port: 4200,
    });
  });

  it.each([
    ["ANTHROPIC_API_KEY", "sk-ant-oat01-a-subscription-token-000000"],
    ["ANTHROPIC_API_KEY", ""],
    ["GATEWAY_CONTROL_TOKEN", "short"],
    ["GATEWAY_CONTROL_SOCKET", "control.sock"],
    ["GATEWAY_PORT", "70000"],
    ["NODE_ENV", "staging"],
  ])("refuses %s=%s without quoting it", (key, value) => {
    let error: unknown;
    try {
      loadConfig({ ...env, [key]: value });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(key);
    if (value) expect((error as Error).message).not.toContain(value);
  });

  it("refuses the secrets of other components outside development", () => {
    for (const key of FORBIDDEN_SECRETS) {
      expect(() => loadConfig({ ...env, [key]: "x" })).toThrow(key);
      expect(() => loadConfig({ ...env, NODE_ENV: "development", [key]: "x" })).not.toThrow();
    }
  });
});
