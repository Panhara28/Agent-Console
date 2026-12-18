import { type BrokerJobQuery, MAX_SANDBOX_LINE_BYTES } from "@agent-console/shared";

// Fixed in code: the worker can ask for less, never for more (docs/plans/phase-3.md).

export const MAX_TURNS = 60;
export const MAX_COST_USD = 5;
export const MAX_TIME_SECONDS = 30 * 60;
/** Jobs at once, on this host. Raise only after measuring memory (decision 7). */
export const MAX_JOBS = 1;

export const SANDBOX_LIMITS = {
  cpus: "2",
  memory: "4g",
  pids: 256,
  workBytes: "1g",
  tmpBytes: "64m",
} as const;
/** The image's non-root user. */
export const SANDBOX_USER = "10001:10001";
/** The gateway's name inside a sandbox, and its port. */
export const GATEWAY_HOST = "gateway";
export const GATEWAY_PORT = 4200;

/** The sandbox's input: file list and compressed tarball. */
export const MAX_INPUT_BYTES = 140 * 1024 * 1024;
/** One line of the sandbox's output. A longer one ends the job. */
export const MAX_LINE_BYTES = MAX_SANDBOX_LINE_BYTES;
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** After the time limit: to stop the container, destroy it and read the cost. */
export const STOP_SECONDS = 10;

export interface JobRequest extends BrokerJobQuery {
  jobId: string;
}

export function clamp(request: JobRequest): JobRequest {
  return {
    ...request,
    maxTurns: Math.min(request.maxTurns, MAX_TURNS),
    maxCostUsd: Math.min(request.maxCostUsd, MAX_COST_USD),
    timeLimitSeconds: Math.min(request.timeLimitSeconds, MAX_TIME_SECONDS),
  };
}

/** Docker names: only our ids go in, so nothing from a request can become an argument. */
export const names = (jobId: string) => ({
  container: `ac-job-${jobId}`,
  network: `ac-job-${jobId}`,
});
export const JOB_LABEL = "agent-console.job";

export interface SandboxSettings {
  /** By digest in production. */
  image: string;
  /** gVisor in production; tests on a laptop may use runc. */
  runtime: string;
}

/** Every argument of `docker run`. Nothing from the worker but the clamped numbers. */
export function runArguments(
  request: JobRequest,
  settings: SandboxSettings,
  gatewayIp: string,
): string[] {
  const { container, network } = names(request.jobId);
  return [
    "run",
    "--interactive",
    // Never fetched at job time: only the image the VM was given.
    "--pull",
    "never",
    // Reaps the processes the CLI's subagents leave.
    "--init",
    "--name",
    container,
    "--label",
    `${JOB_LABEL}=${request.jobId}`,
    "--runtime",
    settings.runtime,
    "--network",
    network,
    "--add-host",
    `${GATEWAY_HOST}:${gatewayIp}`,
    "--user",
    SANDBOX_USER,
    "--read-only",
    "--tmpfs",
    `/work:rw,nosuid,nodev,noexec,size=${SANDBOX_LIMITS.workBytes},uid=10001,gid=10001,mode=0700`,
    "--tmpfs",
    `/tmp:rw,nosuid,nodev,noexec,size=${SANDBOX_LIMITS.tmpBytes},uid=10001,gid=10001,mode=0700`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--cpus",
    SANDBOX_LIMITS.cpus,
    "--memory",
    SANDBOX_LIMITS.memory,
    "--memory-swap",
    SANDBOX_LIMITS.memory,
    "--pids-limit",
    String(SANDBOX_LIMITS.pids),
    "--log-driver",
    "none",
    // The value comes from the broker's own environment for `docker`, never from argv: a
    // process list on the host must not show it.
    "--env",
    "ANTHROPIC_API_KEY",
    "--env",
    `ANTHROPIC_BASE_URL=http://${GATEWAY_HOST}:${GATEWAY_PORT}`,
    settings.image,
    "--type",
    request.type,
    "--max-turns",
    String(request.maxTurns),
    "--max-budget-usd",
    String(request.maxCostUsd),
  ];
}

/** An internal network without a host address: the sandbox reaches the gateway, nothing else. */
export function networkArguments(jobId: string): string[] {
  const { network } = names(jobId);
  return [
    "network",
    "create",
    "--internal",
    "--ipv6=false",
    "--label",
    `${JOB_LABEL}=${jobId}`,
    "--opt",
    "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    network,
  ];
}

/**
 * Docker Engine 28 or later: older ones ignore `gateway_mode_ipv4=isolated`, and before 26 an
 * internal network still forwarded DNS queries (CVE-2024-29018).
 */
export const MIN_ENGINE_MAJOR = 28;

export function engineSupported(version: string): boolean {
  const match = /^(\d+)\.\d+\.\d+/.exec(version.trim());
  return match !== null && Number(match[1]) >= MIN_ENGINE_MAJOR;
}
