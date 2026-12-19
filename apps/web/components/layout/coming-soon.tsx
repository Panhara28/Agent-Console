import { PageShell } from "@/components/layout/page-shell";
import { Card, CardContent } from "@/components/ui/card";
import { PAGES, type PageKey } from "@/lib/nav";

/** Holds a page's place in the layout until its own step of Phase 4 builds it. */
export function ComingSoon({ page }: Readonly<{ page: PageKey }>) {
  const { title, description } = PAGES[page];
  return (
    <PageShell title={title} description={description}>
      <Card>
        <CardContent className="py-10 text-center text-sm text-muted-foreground">
          This page isn&apos;t built yet.
        </CardContent>
      </Card>
    </PageShell>
  );
}
