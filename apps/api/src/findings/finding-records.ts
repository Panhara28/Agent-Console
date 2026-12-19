import {
  type AllFindingsQuery,
  type Finding,
  type FindingPage,
  FindingPageSchema,
  FindingSchema,
} from "@agent-console/shared";
import type { Prisma } from "../generated/prisma/client";

/** Exactly the Finding fields. */
export const FINDING_SELECT = {
  id: true,
  runId: true,
  repositoryId: true,
  severity: true,
  category: true,
  file: true,
  line: true,
  title: true,
  exploitScenario: true,
  fix: true,
  status: true,
  createdAt: true,
} satisfies Prisma.FindingSelect;

export function toFinding(
  row: Prisma.FindingGetPayload<{ select: typeof FINDING_SELECT }>,
): Finding {
  return FindingSchema.parse({ ...row, createdAt: row.createdAt.toISOString() });
}

/** A page of findings in id order, which is the order they were saved in. */
export async function findingPage(
  db: Prisma.TransactionClient,
  query: AllFindingsQuery,
  order: "asc" | "desc",
): Promise<FindingPage> {
  const { cursor, limit, repositoryId, runId, severity, status } = query;
  const rows = await db.finding.findMany({
    // Prisma leaves out the filters that are undefined.
    where: {
      id: cursor ? (order === "asc" ? { gt: cursor } : { lt: cursor }) : undefined,
      repositoryId,
      runId,
      severity,
      status,
    },
    orderBy: { id: order },
    take: limit + 1,
    select: FINDING_SELECT,
  });
  const page = rows.slice(0, limit);
  return FindingPageSchema.parse({
    items: page.map(toFinding),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  });
}
