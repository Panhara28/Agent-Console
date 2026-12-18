import { mkdir } from "node:fs/promises";
import { parseArguments } from "./arguments.js";
import { prepareSource } from "./prepare.js";

// The image's entry point, as the non-root user. Stdout is read by the worker, through the
// broker: one JSON line per message. Nothing from the repository is ever written to stderr.

/** On the work directory's tmpfs: its size limit is the last backstop. */
export const REPOSITORY = "/work/repo";

async function main(): Promise<number> {
  try {
    parseArguments(process.argv.slice(2));
  } catch {
    process.stderr.write("Unexpected arguments\n");
    return 2;
  }
  await mkdir(REPOSITORY, { mode: 0o700 });
  const { message } = await prepareSource(process.stdin, REPOSITORY);
  process.stdout.write(`${JSON.stringify(message)}\n`);
  if (message.type !== "source_checked" || !message.check.ok) return 1;
  // 3e-3: start `claude` here with the runner's arguments and pass its stream-json lines on.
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
