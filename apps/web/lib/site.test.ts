import { pageTitle, siteConfig } from "./site";

describe("pageTitle", () => {
  it("returns the site name when no page is given", () => {
    expect(pageTitle()).toBe(siteConfig.name);
    expect(pageTitle("   ")).toBe(siteConfig.name);
  });

  it("prefixes the page name", () => {
    expect(pageTitle(" Runs ")).toBe("Runs · Agent Console");
  });
});
