import { mkdir } from "node:fs/promises";
import { AGENT_HOME, runAgent } from "./agent.js";
import { inputFitsJob, parseArguments, type SandboxArguments } from "./arguments.js";
import { changeLines, changeMessages } from "./implement.js";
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
  const has = { finding: input?.finding !== undefined, plan: input?.plan !== undefined };
  if (!inputFitsJob(args.type, has)) {
    process.stderr.write("The input doesn't fit the job\n");
    return 2;
  }
  // Its stream-json lines follow the message line. Its exit code is the sandbox's.
  const { code, answer } = await runAgent(args, REPOSITORY, process.stdout, {
    ...(input?.finding === undefined ? {} : { finding: input.finding }),
    ...(input?.plan === undefined ? {} : { plan: input.plan }),
  });
  if (args.type !== "implement_fix" || code !== 0 || input === undefined) return code;
  // The edits of its answer, applied here to the checked source: after its last line.
  const messages = await changeMessages(answer, REPOSITORY, input.entries);
  for (const line of changeLines(messages)) process.stdout.write(`${line}\n`);
  return 0;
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
