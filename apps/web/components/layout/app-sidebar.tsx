"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useUser } from "@/components/auth/auth-gate";
import { UserMenu } from "@/components/layout/user-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";
import { isActive, navFor, PAGES } from "@/lib/nav";
import { siteConfig } from "@/lib/site";

export function AppSidebar() {
  const pathname = usePathname();
  const { setOpenMobile } = useSidebar();
  const { role } = useUser();

  return (
    <Sidebar variant="floating" collapsible="icon">
      <SidebarHeader className="p-3">
        <Link
          href="/"
          className="flex items-center gap-2.5 rounded-lg px-1 pt-1 font-semibold focus-visible:outline-2"
        >
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">
            A
          </span>
          <span className="truncate group-data-[collapsible=icon]:hidden">{siteConfig.name}</span>
        </Link>
      </SidebarHeader>
      <SidebarContent className="gap-0 [scrollbar-width:thin]">
        {navFor(role).map((group) => (
          <SidebarGroup key={group.label} className="px-3 py-1.5">
            <SidebarGroupLabel className="h-7 text-[11px] font-medium tracking-wide uppercase">
              {group.label}
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu className="gap-0.5">
                {group.items.map((key) => {
                  const { href, title, icon: Icon } = PAGES[key];
                  const active = isActive(pathname, key);
                  return (
                    <SidebarMenuItem key={key}>
                      <SidebarMenuButton
                        isActive={active}
                        tooltip={title}
                        render={
                          <Link
                            href={href}
                            aria-current={active ? "page" : undefined}
                            onClick={() => setOpenMobile(false)}
                          />
                        }
                        className="rounded-lg border border-transparent data-active:border-sidebar-border"
                      >
                        <Icon />
                        <span>{title}</span>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter className="border-t p-3">
        <UserMenu />
      </SidebarFooter>
    </Sidebar>
  );
}
