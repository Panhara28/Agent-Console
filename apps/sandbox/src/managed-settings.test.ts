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

/** Whether one path segment matches a glob segment, where `*` is any run of characters. */
function segmentMatches(glob: string, segment: string): boolean {
  const parts = glob.split("*");
  const first = parts[0] ?? "";
  const last = parts[parts.length - 1] ?? "";
  if (parts.length === 1) return glob === segment;
  if (!segment.startsWith(first) || segment.length < first.length + last.length) return false;
  if (!segment.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = segment.indexOf(part, at);
    if (found === -1 || found + part.length > segment.length - last.length) return false;
    at = found + part.length;
  }
  return true;
}

/** Whether a path matches a rule's glob: `*` within a folder, `**` for any number of folders. */
function globMatches(glob: string[], path: string[]): boolean {
  const [head, ...rest] = glob;
  if (head === undefined) return path.length === 0;
  if (head === "**") {
    return globMatches(rest, path) || (path.length > 0 && globMatches(glob, path.slice(1)));
  }
  const [segment, ...after] = path;
  return segment !== undefined && segmentMatches(head, segment) && globMatches(rest, after);
}

const denies = (glob: string, path: string) => globMatches(glob.split("/"), path.split("/"));

describe("the test's glob matcher", () => {
  it("matches as the CLI's rules do", () => {
    expect(denies("/proc/**", "/proc/self/environ")).toBe(true);
    expect(denies("/work/*", "/work/repo")).toBe(true); // the rule that once hid the repository
    expect(denies("/work/repo/**/*.png", "/work/repo/a/b.png")).toBe(true);
    expect(denies("/work/repo/**/*.png", "/work/repo/b.png")).toBe(true);
    expect(denies("/work/repo/**/*.png", "/work/repo/src/app.ts")).toBe(false);
    expect(denies("/etc/**", "/work/repo")).toBe(false);
  });
});

describe("the kit's managed settings", () => {
  it("never deny the repository or a folder above it", () => {
    // The CLI refuses a file when any of its folders matches a deny rule: `Read(//work/*)`
    // once matched /work/repo and hid the whole repository (found by the isolation suite).
    const folders = ["/work", REPOSITORY, `${REPOSITORY}/src`, `${REPOSITORY}/src/app.ts`];
    for (const rule of readRules) {
      for (const folder of folders) {
        expect({ rule, folder, denied: denies(rule, folder) }).toEqual({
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
