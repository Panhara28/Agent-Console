import type { Metadata } from "next";
import { ComingSoon } from "@/components/layout/coming-soon";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Findings") };

export default function FindingsPage() {
  return <ComingSoon page="findings" />;
}
