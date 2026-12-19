import type { Metadata } from "next";
import { ComingSoon } from "@/components/layout/coming-soon";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Users") };

export default function UsersPage() {
  return <ComingSoon page="users" />;
}
