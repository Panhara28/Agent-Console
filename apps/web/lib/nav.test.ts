import { isActive, locate, NAV_GROUPS, PAGES } from "@/lib/nav";

describe("nav", () => {
  it("lists every page in exactly one group", () => {
    const listed = NAV_GROUPS.flatMap((group) => group.items).sort();
    expect(listed).toEqual(Object.keys(PAGES).sort());
  });

  it("matches a detail path to its page, but not a path that only shares a prefix", () => {
    expect(locate("/runs/abc")?.page).toBe(PAGES.runs);
    expect(locate("/runsmore")).toBeUndefined();
    expect(isActive("/runs", "overview")).toBe(false);
  });
});
