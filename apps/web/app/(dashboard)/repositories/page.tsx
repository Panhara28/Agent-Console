import type { Metadata } from "next";
import { PageShell } from "@/components/layout/page-shell";
import { RepositoryList } from "@/components/repositories/repository-list";
import { PAGES } from "@/lib/nav";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Repositories") };

export default function RepositoriesPage() {
  return (
    <PageShell title={PAGES.repositories.title} description={PAGES.repositories.description}>
      <RepositoryList />
    </PageShell>
  );
}
