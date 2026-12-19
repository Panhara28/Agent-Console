import type { Metadata } from "next";
import { AuditLog } from "@/components/audit/audit-log";
import { AdminOnly } from "@/components/auth/admin-only";
import { PageShell } from "@/components/layout/page-shell";
import { PAGES } from "@/lib/nav";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle(PAGES.audit.title) };

export default function Page() {
  return (
    <PageShell title={PAGES.audit.title} description={PAGES.audit.description}>
      <AdminOnly>
        <AuditLog />
      </AdminOnly>
    </PageShell>
  );
}
