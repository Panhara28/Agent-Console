import type { ReactNode } from "react";

/** Standard page frame: title, description and content. */
export function PageShell({
  title,
  description,
  children,
}: Readonly<{ title: string; description: string; children: ReactNode }>) {
  return (
    <div className="flex flex-col gap-4">
      <div className="px-1 pt-1">
        <h1 className="text-xl font-semibold tracking-tight text-balance">{title}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}
