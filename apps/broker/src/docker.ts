import { type ChildProcess, execFile, spawn } from "node:child_process";

/** Runs the docker CLI without a shell. Arguments are an array; nothing is ever parsed by a shell. */
export interface Docker {
  run(args: readonly string[], timeoutMs?: number): Promise<string>;
  /** For `docker run`: its stdin, stdout and stderr are the container's. */
  spawn(args: readonly string[], env: Record<string, string>): ChildProcess;
}

export class DockerError extends Error {
  constructor(command: string) {
    // The subcommand only: arguments can hold ids, never secrets, but keep the log short.
    super(`docker ${command} failed`);
    this.name = "DockerError";
  }
}

/** Only what `docker` itself needs. The broker's other settings never reach it. */
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  for (const key of ["DOCKER_HOST", "DOCKER_CONFIG", "HOME"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

export const dockerCli: Docker = {
  run(args, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      execFile(
        "docker",
        [...args],
        { env: baseEnv(), timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout) => (err ? reject(new DockerError(args[0] ?? "")) : resolve(stdout.trim())),
      );
    });
  },
  spawn(args, env) {
    return spawn("docker", [...args], {
      env: { ...baseEnv(), ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
  },
};
