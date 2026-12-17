import { type ChildProcess, spawn } from "node:child_process";
import type { JobUsage } from "@agent-console/shared";
import type { Docker } from "../docker.js";
import type { GatewayControl } from "../gateway-client.js";

export const JOB_ID = "01890a5d-ac96-774b-bcce-b302099a8057";
export const USAGE: JobUsage = { turns: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.25 };

/** Records every command. `docker run` starts `node -e <container>` instead of a container. */
export class FakeDocker implements Docker {
  readonly commands: string[][] = [];
  spawnEnv: Record<string, string> | undefined;
  child: ChildProcess | undefined;
  failOn: string | undefined;
  constructor(public container = "process.stdin.pipe(process.stdout)") {}

  async run(args: readonly string[]): Promise<string> {
    this.commands.push([...args]);
    if (args[0] === this.failOn || (args[0] === "network" && args[1] === this.failOn)) {
      throw new Error("docker failed");
    }
    if (args[0] === "kill") this.child?.kill("SIGKILL");
    if (args[0] === "inspect") return "10.99.0.2";
    return "";
  }

  spawn(args: readonly string[], env: Record<string, string>): ChildProcess {
    this.commands.push([...args]);
    this.spawnEnv = env;
    this.child = spawn(process.execPath, ["-e", this.container], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    return this.child;
  }

  ran(...prefix: string[]): boolean {
    return this.commands.some((command) => prefix.every((part, i) => command[i] === part));
  }
}

export class FakeGateway implements GatewayControl {
  registered: { jobId: string; maxCostUsd: number; timeLimitSeconds: number } | undefined;
  ended = false;
  failEnd = false;
  /** Runs while registering: a test can make the worker leave then. */
  onRegister: (() => Promise<void>) | undefined;
  async register(jobId: string, maxCostUsd: number, timeLimitSeconds: number) {
    this.registered = { jobId, maxCostUsd, timeLimitSeconds };
    await this.onRegister?.();
    return "acj_job-credential";
  }
  async usage() {
    return USAGE;
  }
  async end() {
    this.ended = true;
    if (this.failEnd) throw new Error("gone");
    return USAGE;
  }
}
