import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** Lints a snippet as if it were apps/api/src/probe.ts, with the repo's real ESLint config. */
function lint(code: string): string[] {
  const apiRoot = join(__dirname, "..", "..");
  const result = spawnSync(
    join(apiRoot, "..", "..", "node_modules", ".bin", "eslint"),
    ["--format", "json", "--stdin", "--stdin-filename", join(apiRoot, "src", "probe.ts")],
    { cwd: apiRoot, input: code, encoding: "utf8" },
  );
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`eslint failed to run: ${result.stderr}`);
  }
  const [file] = JSON.parse(result.stdout) as { messages: { ruleId: string; message: string }[] }[];
  return (file?.messages ?? [])
    .filter((m) => m.ruleId === "no-restricted-syntax")
    .map((m) => m.message);
}

const prelude = `
declare const logger: { log(...a: unknown[]): void; error(...a: unknown[]): void; warn(...a: unknown[]): void };
declare const req: { headers: Record<string, string>; cookies: Record<string, string>; body: unknown; method: string; url: string };
declare const res: { statusCode: number };
declare const request: typeof req;
export {};
`;

describe("lint rule: never log requests, headers or cookies", () => {
  it.each([
    "logger.log(req);",
    "logger.error('failed', request);",
    "logger.warn(res);",
    "logger.log(req.headers);",
    "logger.log(req.cookies);",
    "logger.error({ h: req.headers.cookie });",
    "logger.log(`cookie ${request.headers['cookie']}`);",
    "logger.log(req.body);",
    "logger.log({ req });",
    "logger.error('bad', { context: { request } });",
    "logger.log(JSON.stringify(req));",
    "logger.log(`request: ${req}`);",
    "logger.warn([res]);",
  ])(
    "flags %s",
    (statement) => {
      expect(lint(`${prelude}${statement}\n`)).not.toHaveLength(0);
    },
    30_000,
  );

  it("allows logging specific safe fields", () => {
    expect(lint(`${prelude}logger.log(req.method, req.url, res.statusCode);\n`)).toEqual([]);
  }, 30_000);
});
