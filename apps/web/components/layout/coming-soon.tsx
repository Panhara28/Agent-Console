import { AdminOnly } from "@/components/auth/admin-only";
import { PageShell } from "@/components/layout/page-shell";
import { Card, CardContent } from "@/components/ui/card";
import { PAGES, type PageKey, type PageMeta } from "@/lib/nav";

/** Holds a page's place in the layout until its own step of Phase 4 builds it. */
export function ComingSoon({ page }: Readonly<{ page: PageKey }>) {
  const { title, description, adminOnly } = PAGES[page] as PageMeta;
  const placeholder = (
    <Card>
      <CardContent className="py-10 text-center text-sm text-muted-foreground">
        This page isn&apos;t built yet.
      </CardContent>
    </Card>
  );
  return (
    <PageShell title={title} description={description}>
      {adminOnly ? <AdminOnly>{placeholder}</AdminOnly> : placeholder}
    </PageShell>
  );
}
