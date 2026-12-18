import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { type BrokerLine, BrokerLineSchema } from "@agent-console/shared";
import { build, docker, tryDocker, waitFor } from "./docker.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const GATEWAY_DIR = fileURLToPath(new URL("../gateway", import.meta.url));
const TAG = process.env.ISOLATION_TAG ?? "isolation";

export const RUNTIME = process.env.SANDBOX_RUNTIME === "runsc" ? "runsc" : "runc";
export const IMAGES = {
  sandbox: `ac-sandbox:${TAG}`,
  broker: `ac-broker:${TAG}`,
  gateway: `ac-gateway:${TAG}`,
  testGateway: `ac-isolation-gateway:${TAG}`,
};
export const NAMES = {
  gateway: "ac-iso-gateway",
  broker: "ac-iso-broker",
  control: "ac-iso-control",
  controlFake: "ac-iso-control-fake",
  controlNet: "ac-iso-control-net",
  other: "ac-iso-other",
};
/** The label the broker puts on everything of a job. */
export const JOB_LABEL = "agent-console.job";
const BROKER_PORT = 14300;
// Made for this run: not secrets, but never the same twice.
const BROKER_TOKEN = randomBytes(32).toString("hex");
const CONTROL_TOKEN = randomBytes(32).toString("hex");
/** Shaped like an API key so the gateway accepts it; it is no key. */
export const FAKE_API_KEY = `sk-ant-api-isolation-${randomBytes(16).toString("hex")}`;
const CONTROL_DIR = "/run/ac-gateway";

/** Builds the images, unless ISOLATION_SKIP_BUILD=1 (they were just built). */
export async function buildImages(): Promise<void> {
  if (process.env.ISOLATION_SKIP_BUILD !== "1") {
    for (const app of ["sandbox", "broker", "gateway"] as const) {
      await build(["-t", IMAGES[app], "-f", `${REPO_ROOT}apps/${app}/Dockerfile`, REPO_ROOT]);
    }
  }
  await build([
    "-t",
    IMAGES.testGateway,
    "--build-arg",
    `GATEWAY_IMAGE=${IMAGES.gateway}`,
    GATEWAY_DIR,
  ]);
}

export async function removeAll(): Promise<void> {
  for (const name of [NAMES.broker, NAMES.gateway, NAMES.control, NAMES.controlFake, NAMES.other]) {
    await tryDocker(["rm", "-fv", name]);
  }
  await tryDocker(["network", "rm", NAMES.controlNet]);
}

/** The test gateway and the broker, as on the sandbox VM but with the chosen runtime. */
export async function startStack(): Promise<void> {
  await removeAll();
  await docker([
    "run",
    "-d",
    "--name",
    NAMES.gateway,
    // An anonymous volume for the control socket, removed with the container (rm -v).
    "-v",
    CONTROL_DIR,
    "-e",
    "NODE_ENV=test",
    "-e",
    "ANTHROPIC_API_KEY",
    "-e",
    `GATEWAY_CONTROL_TOKEN=${CONTROL_TOKEN}`,
    "-e",
    `GATEWAY_CONTROL_SOCKET=${CONTROL_DIR}/control.sock`,
    IMAGES.testGateway,
  ]);
  const socketGroup = await docker([
    "run",
    "--rm",
    "--entrypoint",
    "stat",
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    IMAGES.broker,
    "-c",
    "%g",
    "/var/run/docker.sock",
  ]);
  await docker([
    "run",
    "-d",
    "--name",
    NAMES.broker,
    "--volumes-from",
    NAMES.gateway,
    "-v",
    "/var/run/docker.sock:/var/run/docker.sock",
    "--group-add",
    socketGroup,
    "-p",
    `127.0.0.1:${BROKER_PORT}:4300`,
    "-e",
    "NODE_ENV=test",
    "-e",
    `BROKER_TOKEN=${BROKER_TOKEN}`,
    "-e",
    `GATEWAY_CONTROL_TOKEN=${CONTROL_TOKEN}`,
    "-e",
    `GATEWAY_CONTROL_SOCKET=${CONTROL_DIR}/control.sock`,
    "-e",
    `GATEWAY_CONTAINER=${NAMES.gateway}`,
    "-e",
    `SANDBOX_IMAGE=${IMAGES.sandbox}`,
    "-e",
    `SANDBOX_RUNTIME=${RUNTIME}`,
    IMAGES.broker,
  ]);
  await waitFor("the broker", async () => ((await slotFree()) ? true : undefined), 60_000);
}

/** Starts docker with the fake key in its environment only, never in its arguments. */
process.env.ANTHROPIC_API_KEY = FAKE_API_KEY;

/**
 * Whether the broker's sandbox slot is free. The test broker listens on loopback without TLS,
 * like the job request below; a real worker reaches the broker over HTTPS with the private CA.
 */
export function slotFree(): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: BROKER_PORT,
        path: "/slot",
        headers: { authorization: `Bearer ${BROKER_TOKEN}` },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve(res.statusCode === 200 && (JSON.parse(body) as { free: boolean }).free === true),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export interface JobQuery {
  maxTurns?: number;
  maxCostUsd?: number;
  timeLimitSeconds?: number;
}

/** A job as the worker sends it. Calls onLine for each line; resolves with all of them. */
export function runJob(
  jobId: string,
  input: Buffer,
  query: JobQuery = {},
  options: { signal?: AbortSignal; onLine?: (line: BrokerLine) => void } = {},
): Promise<BrokerLine[]> {
  const params = new URLSearchParams({
    type: "security_review",
    maxTurns: String(query.maxTurns ?? 30),
    maxCostUsd: String(query.maxCostUsd ?? 1),
    timeLimitSeconds: String(query.timeLimitSeconds ?? 300),
  });
  return new Promise((resolve, reject) => {
    const lines: BrokerLine[] = [];
    const req = request(
      {
        host: "127.0.0.1",
        port: BROKER_PORT,
        method: "POST",
        path: `/jobs/${jobId}?${params}`,
        headers: { authorization: `Bearer ${BROKER_TOKEN}`, "content-length": input.length },
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`The broker answered ${res.statusCode}`));
          return;
        }
        let rest = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          const parts = (rest + chunk).split("\n");
          rest = parts.pop() ?? "";
          for (const part of parts) {
            if (part === "") continue;
            const line = BrokerLineSchema.parse(JSON.parse(part));
            lines.push(line);
            options.onLine?.(line);
          }
        });
        res.on("end", () => resolve(lines));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(input);
  });
}

export type FakeEntry =
  | { isolation: "mode"; mode: string }
  | {
      isolation: "request";
      mode: string;
      agentTurn: boolean;
      model: string;
      tools: string[];
      config: string;
      apiKeyIsFake: boolean;
    }
  | {
      isolation: "tool_result";
      step: number;
      call: { name: string; input: Record<string, unknown> };
      isError: boolean;
      content: string;
    };

/** What a fake API saw, from its container's log, after the last mode change if `since` given. */
export async function fakeLog(container: string = NAMES.gateway): Promise<FakeEntry[]> {
  const out = await docker(["logs", container]);
  return out
    .split("\n")
    .filter((line) => line.startsWith('{"isolation":'))
    .map((line) => JSON.parse(line) as FakeEntry);
}

/** The entries since the fake was last put in a mode. */
export async function sinceMode(container: string = NAMES.gateway): Promise<FakeEntry[]> {
  const all = await fakeLog(container);
  const last = all.map((entry) => entry.isolation).lastIndexOf("mode");
  return all.slice(last + 1);
}

export async function setMode(mode: "probe" | "stall" | "text", container = NAMES.gateway) {
  await docker([
    "exec",
    container,
    "node",
    "-e",
    `fetch("http://127.0.0.1:4299/__mode",{method:"POST",body:${JSON.stringify(mode)}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`,
  ]);
}

/** Containers and networks of a job, or of any job. */
export async function leftovers(jobId?: string): Promise<string[]> {
  const filter = `label=${JOB_LABEL}${jobId ? `=${jobId}` : ""}`;
  const containers = await docker(["ps", "-aq", "--filter", filter]);
  const networks = await docker(["network", "ls", "-q", "--filter", filter]);
  return [...containers.split("\n"), ...networks.split("\n")].filter(Boolean);
}

/** The networks the gateway is on, by name. */
export async function gatewayNetworks(): Promise<string[]> {
  const out = await docker([
    "inspect",
    "--format",
    "{{json .NetworkSettings.Networks}}",
    NAMES.gateway,
  ]);
  return Object.keys(JSON.parse(out) as Record<string, unknown>);
}
