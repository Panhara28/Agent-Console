import type { Metadata } from "next";
import { ComingSoon } from "@/components/layout/coming-soon";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Runs") };

export default function RunsPage() {
  return <ComingSoon page="runs" />;
}
