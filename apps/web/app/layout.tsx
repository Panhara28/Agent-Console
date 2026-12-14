import type { Metadata } from "next";
import type { ReactNode } from "react";
import { pageTitle, siteConfig } from "@/lib/site";

export const metadata: Metadata = {
  title: pageTitle(),
  description: siteConfig.description,
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
