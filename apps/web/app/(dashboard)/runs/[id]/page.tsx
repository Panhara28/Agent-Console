import { RunIdParamSchema } from "@agent-console/shared";
import { notFound } from "next/navigation";
import { RunDetail } from "@/components/runs/run-detail";
import { pageTitle } from "@/lib/site";

export const metadata = { title: pageTitle("Run") };

export default async function RunPage({ params }: Readonly<{ params: Promise<{ id: string }> }>) {
  const id = RunIdParamSchema.safeParse((await params).id);
  if (!id.success) notFound();
  return <RunDetail key={id.data} runId={id.data} />;
}
