import { readFile } from "node:fs/promises";
import type { AgentRunner } from "../src/agent/agent-runner.js";
import { readClaudeStream } from "../src/agent/claude-stream.js";
import { checkSource } from "../../sandbox/src/check-source.js";
import { withUnpacked } from "./git-fixture.js";

export type Recording =
  | "review-success"
  | "review-no-json"
  | "review-max-turns"
  | "review-max-budget"
  | "review-api-error";

export const readRecording = (directory: string, name: Recording) =>
  readFile(`${directory}/${name}.jsonl`);

/**
 * Stands in for the sandbox. It does what the sandbox will do (unpack the source, check it
 * against GitHub's list, run the agent), but replays stored output instead of running `claude`.
 * Test only: it unpacks on this machine, which is fine only for the tests' own fixtures.
 */
export function replayRunner(output: () => Promise<Uint8Array> | Uint8Array): AgentRunner {
  return {
    async *run({ source }) {
      const check = await withUnpacked(source.tarball, (root) => checkSource(root, source.entries));
      if (!check.ok) return { outcome: "source_rejected", check };
      yield { type: "source_checked", check };
      return yield* readClaudeStream(inPieces(await output()));
    },
  };
}

/** Small pieces, as from a pipe: they end in the middle of lines and of characters. */
export async function* inPieces(bytes: Uint8Array, size = 97): AsyncGenerator<Uint8Array> {
  for (let from = 0; from < bytes.length; from += size) yield bytes.subarray(from, from + size);
}
