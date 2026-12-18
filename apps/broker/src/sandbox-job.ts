import { StringDecoder } from "node:string_decoder";
import type { BrokerLine, JobUsage } from "@agent-console/shared";
import type { Docker } from "./docker.js";
import type { GatewayControl } from "./gateway-client.js";
import type { Log } from "./log.js";
import {
  type JobRequest,
  MAX_LINE_BYTES,
  MAX_OUTPUT_BYTES,
  names,
  networkArguments,
  runArguments,
  type SandboxSettings,
  STOP_SECONDS,
} from "./policy.js";

export interface SandboxJobOptions {
  docker: Docker;
  gateway: GatewayControl;
  settings: SandboxSettings;
  /** The gateway's container: joined to each job's network. */
  gatewayContainer: string;
  log: Log;
  usageEveryMs?: number;
}

/**
 * One job: its network, its container, its gateway credential. Whatever happens, everything is
 * destroyed at the end, and the cost is read from the gateway, never from the sandbox.
 */
export async function* runSandboxJob(
  request: JobRequest,
  input: AsyncIterable<Buffer>,
  /** Aborts when the worker's connection closes. */
  signal: AbortSignal,
  options: SandboxJobOptions,
): AsyncGenerator<BrokerLine, void, void> {
  const { docker, gateway, log } = options;
  const { jobId } = request;
  const { container, network } = names(jobId);
  // An object: the timer changes it, which narrowing can't see.
  const state: { reason: "exited" | "time_limit" | "failed" } = { reason: "failed" };
  // Only development and test accept another runtime (config.ts). Said for every job, so a
  // local run can't be mistaken for an isolated one.
  if (options.settings.runtime !== "runsc") {
    log("warn", "this job runs without gVisor: use it for trusted repositories only", {
      jobId,
      runtime: options.settings.runtime,
    });
  }
  let exitCode: number | null = null;
  // A worker that leaves during setup: nothing more is started (found in the security review).
  const stopIfLeft = () => {
    if (signal.aborted) throw new Error("The worker left");
  };
  try {
    // Longer than the job: the container is stopped first, and its last requests must be counted.
    const credential = await gateway.register(
      jobId,
      request.maxCostUsd,
      request.timeLimitSeconds + STOP_SECONDS,
    );
    stopIfLeft();
    await docker.run(networkArguments(jobId));
    stopIfLeft();
    await docker.run(["network", "connect", network, options.gatewayContainer]);
    stopIfLeft();
    const gatewayIp = await docker.run([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      options.gatewayContainer,
    ]);
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(gatewayIp)) throw new Error("No gateway address");
    stopIfLeft();

    const child = docker.spawn(runArguments(request, options.settings, gatewayIp), {
      ANTHROPIC_API_KEY: credential,
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(null));
    });
    // Ending the `docker run` client ends the output, and with it the loop below, so the cleanup
    // removes the container at once: whether `docker kill` works or not, and even if the daemon
    // hangs. A container created after that can't spend: the cleanup ends its credential.
    const kill = () => {
      child.kill("SIGKILL");
      void docker.run(["kill", container], 15_000).catch(() => undefined);
    };
    const timer = setTimeout(() => {
      state.reason = "time_limit";
      kill();
    }, request.timeLimitSeconds * 1000);
    signal.addEventListener("abort", kill, { once: true });
    if (signal.aborted) kill();
    child.stderr?.resume();
    child.stdin?.on("error", () => undefined);
    void pumpInput(input, child.stdin, kill);

    const usageTimer = setInterval(() => {
      gateway.usage(jobId).then(
        (usage) => pending.push({ t: "usage", usage }),
        () => undefined,
      );
    }, options.usageEveryMs ?? 10_000);
    const pending: BrokerLine[] = [];
    try {
      let output = 0;
      let rest = "";
      // Keeps a character that is split between two chunks whole.
      const decoder = new StringDecoder("utf8");
      // Every line, complete or not: the worker refuses a longer one (found in the review).
      const checked = (line: string) => {
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error("A line is too long");
        return line;
      };
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        output += chunk.length;
        if (output > MAX_OUTPUT_BYTES) throw new Error("The sandbox wrote too much");
        const lines = (rest + decoder.write(chunk)).split("\n");
        rest = checked(lines.pop() ?? "");
        yield* pending.splice(0);
        for (const line of lines) if (line !== "") yield { t: "out", line: checked(line) };
      }
      rest += decoder.end();
      if (rest !== "") yield { t: "out", line: checked(rest) };
      exitCode = await exited;
      if (state.reason !== "time_limit") state.reason = signal.aborted ? "failed" : "exited";
    } finally {
      clearTimeout(timer);
      clearInterval(usageTimer);
      signal.removeEventListener("abort", kill);
      kill();
    }
  } catch (err) {
    log("error", "a sandbox job failed", {
      jobId,
      error: err instanceof Error ? err.name : "unknown",
    });
  } finally {
    const { usage, known } = await cleanUp(jobId, request, options);
    // The worker may be gone: then nobody reads this, and that's fine.
    yield { t: "end", reason: state.reason, exitCode, usage, usageKnown: known };
  }
}

/** Never throws. Each step is tried even if one before it failed. */
async function cleanUp(
  jobId: string,
  request: JobRequest,
  { docker, gateway, gatewayContainer, log }: SandboxJobOptions,
): Promise<{ usage: JobUsage; known: boolean }> {
  const { container, network } = names(jobId);
  const remove = (what: string, args: string[]) =>
    docker.run(args, 30_000).then(
      () => true,
      () => {
        log("warn", `removing a job's ${what} failed`, { jobId });
        return false;
      },
    );
  await remove("container", ["rm", "--force", "--volumes", container]);
  // Before the networks: from here on, nothing the job started can spend.
  const result = await gateway.end(jobId).then(
    (usage) => ({ usage, known: true }),
    () => null,
  );
  // Once more, for a container the daemon created after the first try.
  await remove("container", ["rm", "--force", "--volumes", container]);
  await remove("network link", ["network", "disconnect", "--force", network, gatewayContainer]);
  await remove("network", ["network", "rm", network]);
  if (result) return result;
  log("error", "the gateway couldn't say what a job cost: its whole budget counts", { jobId });
  const usage = { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: request.maxCostUsd };
  return { usage, known: false };
}

async function pumpInput(
  input: AsyncIterable<Buffer>,
  stdin: NodeJS.WritableStream | null,
  kill: () => void,
): Promise<void> {
  if (!stdin) return;
  try {
    for await (const chunk of input) {
      if (!stdin.write(chunk)) await new Promise((resolve) => stdin.once("drain", resolve));
    }
    stdin.end();
  } catch {
    kill();
  }
}

/** Removes what a crashed broker left behind. Only labelled objects, and never a running job. */
export async function removeOrphans(
  docker: Docker,
  gatewayContainer: string,
  running: ReadonlySet<string>,
  log: Log,
): Promise<void> {
  const list = async (args: string[]) =>
    (await docker.run(args)).split("\n").filter((line) => /^[\w-]+ [\w-]+$/.test(line));
  const label = `{{.ID}} {{.Label "agent-console.job"}}`;
  for (const line of await list([
    "ps",
    "--all",
    "--filter",
    "label=agent-console.job",
    "--format",
    label,
  ])) {
    const [id = "", jobId = ""] = line.split(" ");
    if (running.has(jobId)) continue;
    await docker.run(["rm", "--force", "--volumes", id]).catch(() => undefined);
    log("warn", "removed an orphaned sandbox", { jobId });
  }
  for (const line of await list([
    "network",
    "ls",
    "--filter",
    "label=agent-console.job",
    "--format",
    label,
  ])) {
    const [id = "", jobId = ""] = line.split(" ");
    if (running.has(jobId)) continue;
    await docker
      .run(["network", "disconnect", "--force", id, gatewayContainer])
      .catch(() => undefined);
    await docker.run(["network", "rm", id]).catch(() => undefined);
  }
}
