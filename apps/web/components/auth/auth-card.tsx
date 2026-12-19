import type { ReactNode } from "react";
import { siteConfig } from "@/lib/site";

/** The centred panel of the sign-in pages. */
export function AuthCard({
  title,
  description,
  children,
}: Readonly<{ title: string; description: string; children: ReactNode }>) {
  return (
    <main className="grid min-h-svh place-items-center p-4">
      <div className="glass flex w-full max-w-sm flex-col gap-5 p-6">
        <div className="flex items-center gap-2.5 font-semibold">
          <span className="grid size-7 place-items-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">
            A
          </span>
          {siteConfig.name}
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
        {children}
      </div>
    </main>
  );
}
