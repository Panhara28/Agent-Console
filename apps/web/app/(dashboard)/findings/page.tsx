import type { Metadata } from "next";
import { FindingList } from "@/components/findings/finding-list";
import { PageShell } from "@/components/layout/page-shell";
import { PAGES } from "@/lib/nav";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Findings") };

export default function FindingsPage() {
  return (
    <PageShell title={PAGES.findings.title} description={PAGES.findings.description}>
      <FindingList />
    </PageShell>
  );
}
