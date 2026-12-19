import type { Metadata } from "next";
import { ComingSoon } from "@/components/layout/coming-soon";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Repositories") };

export default function RepositoriesPage() {
  return <ComingSoon page="repositories" />;
}
