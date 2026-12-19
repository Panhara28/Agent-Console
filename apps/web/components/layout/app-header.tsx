"use client";

import { ChevronRight, Moon, Sun } from "lucide-react";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { locate } from "@/lib/nav";

export function AppHeader() {
  const current = locate(usePathname());
  const { resolvedTheme, setTheme } = useTheme();

  return (
    <header className="glass sticky top-2 z-20 flex h-15 items-center gap-1.5 px-3 backdrop-blur-xl sm:gap-2 sm:px-4">
      <SidebarTrigger className="-ml-1 shrink-0" />
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap">
          {current && current.group !== current.page.title && (
            <>
              <BreadcrumbItem className="hidden whitespace-nowrap text-foreground sm:inline-flex">
                {current.group}
              </BreadcrumbItem>
              <span className="hidden sm:contents">
                <BreadcrumbSeparator>
                  <ChevronRight />
                </BreadcrumbSeparator>
              </span>
            </>
          )}
          <BreadcrumbItem className="min-w-0">
            <BreadcrumbPage className="truncate rounded-lg border bg-muted/40 px-2.5 py-1">
              {current?.page.title ?? "Not found"}
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      <Button
        variant="ghost"
        size="icon"
        className="ml-auto"
        aria-label="Toggle light or dark theme"
        onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
      >
        <Sun className="hidden dark:block" />
        <Moon className="dark:hidden" />
      </Button>
    </header>
  );
}
