import type { CSSProperties, ReactNode } from "react";
import { AuthGate } from "@/components/auth/auth-gate";
import { AppHeader } from "@/components/layout/app-header";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { SidebarProvider } from "@/components/ui/sidebar";

export default function DashboardLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <AuthGate>
      <SidebarProvider style={{ "--sidebar-width": "15.5rem" } as CSSProperties}>
        <a
          href="#main"
          className="sr-only z-50 rounded-lg bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        >
          Skip to content
        </a>
        <AppSidebar />
        <div className="flex min-w-0 flex-1 flex-col gap-4 p-2">
          <AppHeader />
          <main id="main" className="mx-auto w-full max-w-[1600px] pb-8">
            {children}
          </main>
        </div>
      </SidebarProvider>
    </AuthGate>
  );
}
