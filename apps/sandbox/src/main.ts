import { mkdir } from "node:fs/promises";
import { AGENT_HOME, runAgent } from "./agent.js";
import { parseArguments, type SandboxArguments } from "./arguments.js";
import { prepareSource } from "./prepare.js";

// The image's entry point, as the non-root user. Stdout is read by the worker, through the
// broker: one JSON line per message. Nothing from the repository is ever written to stderr.

/** On the work directory's tmpfs: its size limit is the last backstop. */
export const REPOSITORY = "/work/repo";

async function main(): Promise<number> {
  let args: SandboxArguments;
  try {
    args = parseArguments(process.argv.slice(2));
  } catch {
    process.stderr.write("Unexpected arguments\n");
    return 2;
  }
  await mkdir(REPOSITORY, { mode: 0o700 });
  await mkdir(AGENT_HOME, { mode: 0o700 });
  const { message, input } = await prepareSource(process.stdin, REPOSITORY);
  process.stdout.write(`${JSON.stringify(message)}\n`);
  if (message.type !== "source_checked" || !message.check.ok) return 1;
  // An explanation or a plan needs its finding, and a review has none to take.
  if ((args.type !== "security_review") !== (input?.finding !== undefined)) {
    process.stderr.write("The input doesn't fit the job\n");
    return 2;
  }
  // Its stream-json lines follow the message line. Its exit code is the sandbox's.
  return runAgent(args, REPOSITORY, process.stdout, input?.finding);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.stderr.write("The sandbox failed\n");
    process.exitCode = 1;
  },
);
