import { isActive, locate, NAV_GROUPS, navFor, PAGES } from "@/lib/nav";

describe("nav", () => {
  it("lists every page in exactly one group", () => {
    const listed = NAV_GROUPS.flatMap((group) => group.items).sort();
    expect(listed).toEqual(Object.keys(PAGES).sort());
  });

  it("shows the administration pages to admins only", () => {
    const pages = (role: Parameters<typeof navFor>[0]) => navFor(role).flatMap((g) => g.items);
    expect(pages("admin")).toEqual(expect.arrayContaining(["audit", "users"]));
    for (const role of ["viewer", "operator", "approver"] as const) {
      expect(pages(role)).not.toContain("audit");
      expect(pages(role)).not.toContain("users");
    }
    expect(navFor("viewer").map((g) => g.label)).not.toContain("Administration");
  });

  it("matches a detail path to its page, but not a path that only shares a prefix", () => {
    expect(locate("/runs/abc")?.page).toBe(PAGES.runs);
    expect(locate("/runsmore")).toBeUndefined();
    expect(isActive("/runs", "overview")).toBe(false);
  });
});
