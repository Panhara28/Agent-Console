import Link from "next/link";
import { PageShell } from "@/components/layout/page-shell";
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PAGES } from "@/lib/nav";
import { siteConfig } from "@/lib/site";

const SECTIONS = [PAGES.repositories, PAGES.runs, PAGES.findings];

export default function OverviewPage() {
  return (
    <PageShell title={siteConfig.name} description={siteConfig.description}>
      <div className="grid gap-4 md:grid-cols-3">
        {SECTIONS.map(({ href, title, description, icon: Icon }) => (
          <Link key={href} href={href} className="rounded-xl focus-visible:outline-2">
            <Card className="h-full">
              <CardHeader>
                <Icon className="mb-1 size-5 text-primary" />
                <CardTitle>{title}</CardTitle>
                <CardDescription>{description}</CardDescription>
              </CardHeader>
            </Card>
          </Link>
        ))}
      </div>
    </PageShell>
  );
}
