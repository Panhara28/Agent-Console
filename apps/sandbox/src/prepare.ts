import {
  MAX_PATHS_REPORTED,
  type SandboxInput,
  type SandboxSourceMessage,
} from "@agent-console/shared";
import { checkSource } from "./check-source.js";
import { ArchiveError, extractSource } from "./extract.js";
import { InputError, readInput } from "./input.js";

/**
 * Reads the input, unpacks the tarball into `repository` (an empty directory) and checks it
 * against GitHub's list. The message is the sandbox's first line on stdout; only an
 * `ok` check lets the agent start.
 */
export async function prepareSource(
  stdin: AsyncIterable<Buffer>,
  repository: string,
): Promise<{ message: SandboxSourceMessage; input?: SandboxInput }> {
  try {
    const { input, tarball } = await readInput(stdin);
    const extracted = await extractSource(tarball, repository);
    if (extracted.commitSha !== input.commitSha) {
      throw new ArchiveError("The archive is of another commit");
    }
    const check = await checkSource(repository, input.entries);
    if (!check.ok) {
      const cut = (paths: string[]) => paths.slice(0, MAX_PATHS_REPORTED);
      const { missing, changed, unexpected } = check;
      return {
        message: {
          type: "source_checked",
          check: {
            ok: false,
            missing: cut(missing),
            changed: cut(changed),
            unexpected: cut(unexpected),
          },
        },
        input,
      };
    }
    return { message: { type: "source_checked", check }, input };
  } catch (err) {
    if (err instanceof ArchiveError || err instanceof InputError) {
      return { message: { type: "archive_rejected", reason: err.message } };
    }
    throw err;
  }
}
