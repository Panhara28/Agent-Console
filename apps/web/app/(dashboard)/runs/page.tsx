import type { Metadata } from "next";
import { PageShell } from "@/components/layout/page-shell";
import { RunList } from "@/components/runs/run-list";
import { PAGES } from "@/lib/nav";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Runs") };

export default function RunsPage() {
  return (
    <PageShell title={PAGES.runs.title} description={PAGES.runs.description}>
      <RunList />
    </PageShell>
  );
}
