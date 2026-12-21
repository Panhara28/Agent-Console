import { type FixChangeView, FixChangeViewSchema, foldPath } from "@agent-console/shared";
import { PrismaService } from "../prisma/prisma.service";
import { checksByCommit } from "../repositories/ci-checks";
import { ciStatus } from "../repositories/ci-status";

/**
 * What the implement_fix run `runId` made and where its pull request stands: null before the
 * worker has sent a change. The files are those the sandbox made, flagged when the approved plan
 * didn't list them (the plan's list is a hint, not a limit). No file text is read or returned.
 */
export async function fixChangeView(
  prisma: PrismaService,
  runId: string | null,
  /** The plan row's `files` column: JSON that should be a list of paths. */
  planFiles: unknown,
): Promise<FixChangeView | null> {
  if (runId === null) return null;
  const change = await prisma.fixChange.findUnique({
    where: { runId },
    select: {
      summary: true,
      files: true,
      commitSha: true,
      pullRequestNumber: true,
      publishError: true,
      run: { select: { repositoryId: true, repository: { select: { owner: true, name: true } } } },
    },
  });
  if (!change) return null;
  const listed = new Set(
    (Array.isArray(planFiles) ? planFiles : []).flatMap((path) =>
      typeof path === "string" ? [foldPath(path)] : [],
    ),
  );
  const files = (Array.isArray(change.files) ? change.files : []).flatMap((file) => {
    if (typeof file !== "object" || file === null || Array.isArray(file)) return [];
    const { path, action, bytes } = file as Record<string, unknown>;
    if (typeof path !== "string") return [];
    return [{ path, action, bytes, unlisted: !listed.has(foldPath(path)) }];
  });
  const { repositoryId, repository } = change.run;
  const pull =
    change.pullRequestNumber === null
      ? null
      : await prisma.pullRequest.findUnique({
          where: {
            repositoryId_number: { repositoryId, number: change.pullRequestNumber },
          },
          select: { number: true, state: true, draft: true, headSha: true },
        });
  const checks = pull ? await checksByCommit(prisma, repositoryId, [pull.headSha]) : null;
  return FixChangeViewSchema.parse({
    summary: change.summary,
    files,
    publishError: change.publishError,
    // Before GitHub's first webhook for it, the pull request is what was opened: a draft.
    pullRequest: change.pullRequestNumber && {
      number: change.pullRequestNumber,
      url: `https://github.com/${repository.owner}/${repository.name}/pull/${change.pullRequestNumber}`,
      state: pull?.state ?? "open",
      draft: pull?.draft ?? true,
      ciStatus: pull ? ciStatus(checks?.get(pull.headSha) ?? []) : "none",
      headChanged: pull !== null && change.commitSha !== null && change.commitSha !== pull.headSha,
    },
  });
}
