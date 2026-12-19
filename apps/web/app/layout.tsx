import type { Metadata } from "next";
import { Geist_Mono, Inter, Noto_Sans_Khmer } from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { Providers } from "@/components/layout/providers";
import { pageTitle, siteConfig } from "@/lib/site";
import "./globals.css";

const inter = Inter({ variable: "--font-inter", subsets: ["latin"] });
const khmer = Noto_Sans_Khmer({ variable: "--font-khmer", subsets: ["khmer"] });
const mono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: pageTitle(),
  description: siteConfig.description,
};

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  // Reading the request makes every page dynamic, which the per-request nonce needs.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${inter.variable} ${khmer.variable} ${mono.variable} antialiased`}
    >
      <body className="min-h-svh">
        <Providers nonce={nonce}>{children}</Providers>
      </body>
    </html>
  );
}
