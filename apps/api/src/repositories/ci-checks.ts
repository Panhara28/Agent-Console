import { Prisma } from "../generated/prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import type { CiResult } from "./ci-status";

/**
 * Each commit's newest run of every workflow (or app) and trigger. GitHub's run ids only grow.
 * Picked in SQL, because scheduled or manual runs can pile up on one commit without limit.
 */
export async function checksByCommit(
  prisma: Pick<PrismaService, "$queryRaw">,
  repositoryId: string,
  shas: string[],
): Promise<Map<string, CiResult[]>> {
  const byCommit = new Map<string, CiResult[]>();
  if (shas.length === 0) return byCommit;
  const rows = await prisma.$queryRaw<(CiResult & { headSha: string })[]>`
    SELECT headSha, status, conclusion FROM (
      SELECT headSha, status, conclusion, ROW_NUMBER() OVER (
        PARTITION BY headSha, source, producerId, event ORDER BY externalId DESC
      ) AS newest
      FROM \`CiCheck\`
      WHERE repositoryId = ${repositoryId} AND headSha IN (${Prisma.join(shas)})
    ) AS runs
    WHERE newest = 1`;
  for (const { headSha, ...result } of rows) {
    const list = byCommit.get(headSha);
    if (list) list.push(result);
    else byCommit.set(headSha, [result]);
  }
  return byCommit;
}
