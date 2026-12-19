import { randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

const PORT = Number(process.env.WEB_E2E_PORT ?? 3100);
const baseURL = `http://127.0.0.1:${PORT}`;
// The same host name as the web app, so that the session cookies count as same-site.
const apiURL = `http://127.0.0.1:${Number(process.env.WEB_E2E_API_PORT ?? 4190)}`;

// Shared with the stack and the test workers, which inherit this process's environment.
process.env.E2E_API_URL = apiURL;
process.env.E2E_WEB_URL = baseURL;
process.env.E2E_WORKER_TOKEN ??= randomBytes(24).toString("hex");
process.env.E2E_ADMIN_EMAIL ??= `admin-${randomBytes(8).toString("hex")}@example.test`;
process.env.E2E_ADMIN_PASSWORD ??= `pw-${randomBytes(16).toString("hex")}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL, trace: "on-first-retry" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // Builds the web app and the API, then serves both (see e2e/stack/start.mjs). Needs MySQL and
  // Redis: DATABASE_URL (a database whose name ends in _test, already migrated) and REDIS_URL.
  webServer: {
    command: "node e2e/stack/start.mjs",
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: "pipe",
  },
});
