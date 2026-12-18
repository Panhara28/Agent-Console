import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { REPOSITORY } from "./main.js";

const settings = JSON.parse(
  readFileSync(fileURLToPath(new URL("../kit/managed-settings.json", import.meta.url)), "utf8"),
) as { permissions: { deny: string[] }; disableAllHooks: boolean };

/** The paths of the Read rules: `Read(//proc/**)` is /proc/**. */
const readRules = settings.permissions.deny
  .map((rule) => /^Read\(\/(\/.*)\)$/.exec(rule)?.[1])
  .filter((path): path is string => path !== undefined);

/** A glob of a rule, as a regular expression: `*` within a folder, `**` across folders. */
const matcher = (glob: string) =>
  new RegExp(
    `^${glob
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .split("**")
      .map((part) => part.replace(/\*/g, "[^/]*"))
      .join(".*")}$`,
  );

describe("the kit's managed settings", () => {
  it("never deny the repository or a folder above it", () => {
    // The CLI refuses a file when any of its folders matches a deny rule: `Read(//work/*)`
    // once matched /work/repo and hid the whole repository (found by the isolation suite).
    const folders = ["/work", REPOSITORY, `${REPOSITORY}/src`, `${REPOSITORY}/src/app.ts`];
    for (const rule of readRules) {
      for (const folder of folders) {
        expect({ rule, folder, denied: matcher(rule).test(folder) }).toEqual({
          rule,
          folder,
          denied: false,
        });
      }
    }
  });

  it("deny the environment, the system folders, the tools that write or run, and hooks", () => {
    expect(readRules).toEqual(expect.arrayContaining(["/proc/**", "/etc/**", "/tmp/**"]));
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(["Bash", "Edit", "Write", "WebFetch", "WebSearch"]),
    );
    expect(settings.disableAllHooks).toBe(true);
  });
});
