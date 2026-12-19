import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** Nothing we ship may call a GitHub merge endpoint (CLAUDE.md, golden rule 6). */
const FORBIDDEN = [
  /\/merge\b/,
  /\/merges\b/,
  /mergePullRequest/i,
  /enablePullRequestAutoMerge/i,
  /auto_merge/i,
  /\bgraphql\b/i,
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return ["node_modules", "generated", "dist"].includes(name) ? [] : sources(path);
    }
    return /\.(ts|tsx|mjs)$/.test(name) && !/\.(spec|test|e2e-spec)\./.test(name) ? [path] : [];
  });
}

describe("no merge call", () => {
  const root = join(__dirname, "../../..");
  const apps = ["api/src", "worker/src", "broker/src", "sandbox/src", "gateway/src"];
  const files = apps.flatMap((app) => {
    try {
      return sources(join(root, app));
    } catch {
      return [];
    }
  });

  it("scans the API and the agent's apps", () => {
    expect(files.some((file) => file.endsWith("github-app.client.ts"))).toBe(true);
  });

  it.each(FORBIDDEN.map((pattern) => [String(pattern), pattern] as const))(
    "has no %s in any source file",
    (_name, pattern) => {
      const hits = files
        .filter((file) => pattern.test(readFileSync(file, "utf8")))
        .map((file) => relative(root, file));
      expect(hits).toEqual([]);
    },
  );
});
