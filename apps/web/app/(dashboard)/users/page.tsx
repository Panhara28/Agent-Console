import type { Metadata } from "next";
import { UserManagement } from "@/components/users/user-management";
import { AdminOnly } from "@/components/auth/admin-only";
import { PageShell } from "@/components/layout/page-shell";
import { PAGES } from "@/lib/nav";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle(PAGES.users.title) };

export default function Page() {
  return (
    <PageShell title={PAGES.users.title} description={PAGES.users.description}>
      <AdminOnly>
        <UserManagement />
      </AdminOnly>
    </PageShell>
  );
}
