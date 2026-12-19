import { FolderGit2, History, LayoutDashboard, Play, ShieldAlert, Users } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Role } from "@agent-console/shared";

export interface PageMeta {
  href: string;
  title: string;
  description: string;
  icon: LucideIcon;
  /** Hidden from everyone else. The API enforces the same rule. */
  adminOnly?: boolean;
}

export const PAGES = {
  overview: {
    href: "/",
    title: "Overview",
    description: "Run Claude development agents with buttons instead of chat.",
    icon: LayoutDashboard,
  },
  repositories: {
    href: "/repositories",
    title: "Repositories",
    description: "The GitHub repositories the agents can review.",
    icon: FolderGit2,
  },
  runs: {
    href: "/runs",
    title: "Runs",
    description: "Every agent run, its progress and its log.",
    icon: Play,
  },
  findings: {
    href: "/findings",
    title: "Findings",
    description: "Security findings by severity and status.",
    icon: ShieldAlert,
  },
  audit: {
    href: "/audit",
    title: "Audit log",
    description: "Who changed what, and when.",
    icon: History,
    adminOnly: true,
  },
  users: {
    href: "/users",
    title: "Users",
    description: "Accounts and their roles.",
    icon: Users,
    adminOnly: true,
  },
} satisfies Record<string, PageMeta>;

export type PageKey = keyof typeof PAGES;

export const NAV_GROUPS: { label: string; items: PageKey[] }[] = [
  { label: "Overview", items: ["overview"] },
  { label: "Work", items: ["repositories", "runs", "findings"] },
  { label: "Administration", items: ["audit", "users"] },
];

/** The navigation a role sees: pages it can't open are left out. */
export function navFor(role: Role) {
  return NAV_GROUPS.map(({ label, items }) => ({
    label,
    items: items.filter((key) => role === "admin" || !(PAGES[key] as PageMeta).adminOnly),
  })).filter((group) => group.items.length > 0);
}

const isWithin = (pathname: string, href: string) =>
  href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);

export const isActive = (pathname: string, page: PageKey) => isWithin(pathname, PAGES[page].href);

/** The page a path belongs to, with its navigation group. */
export function locate(pathname: string): { group: string; page: PageMeta } | undefined {
  for (const group of NAV_GROUPS) {
    const key = group.items.find((item) => isActive(pathname, item));
    if (key) return { group: group.label, page: PAGES[key] };
  }
  return undefined;
}
