/**
 * What this API may write to GitHub, and nothing else. Reads are never refused here. A write that
 * isn't listed, such as a merge, a branch update or deletion, or any call to the batch API, is refused
 * before it leaves the process (docs/plans/phase-5.md, "Security rules").
 */

const REPO = "/repos/[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}";
/** The only place the agent's work may go. A fix never writes to an existing branch. */
export const FIX_BRANCH_PREFIX = "agent-console/";

const WRITES: {
  method: string;
  path: RegExp;
  body?: (body: Record<string, unknown>) => boolean;
}[] = [
  // Tokens: the App's own calls through auth-app, and revoking one.
  { method: "POST", path: /^\/app\/installations\/[0-9]{1,20}\/access_tokens$/ },
  { method: "DELETE", path: /^\/installation\/token$/ },
  // New objects. Nothing in the repository changes until a ref points at them.
  { method: "POST", path: new RegExp(`^${REPO}/git/(blobs|trees|commits)$`) },
  {
    // Creating a ref, never updating one, and only under our prefix.
    method: "POST",
    path: new RegExp(`^${REPO}/git/refs$`),
    body: ({ ref }) =>
      typeof ref === "string" &&
      ref.startsWith(`refs/heads/${FIX_BRANCH_PREFIX}`) &&
      ref.length <= 200 &&
      !ref.includes(".."),
  },
  {
    // A draft pull request from one of our branches.
    method: "POST",
    path: new RegExp(`^${REPO}/pulls$`),
    body: ({ draft, head }) =>
      draft === true && typeof head === "string" && head.startsWith(FIX_BRANCH_PREFIX),
  },
];

/** Null when the request may go; otherwise why not. The reason never includes the body. */
export function writeRefusal(method: string, pathname: string, body: unknown): string | null {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD") return null;
  const rule = WRITES.find((write) => write.method === verb && write.path.test(pathname));
  if (!rule) return "Refused a GitHub write that isn't on the allowlist";
  if (!rule.body) return null;
  let parsed: unknown;
  try {
    parsed = typeof body === "string" ? JSON.parse(body) : undefined;
  } catch {
    parsed = undefined;
  }
  const fields = typeof parsed === "object" && parsed !== null ? (parsed as object) : undefined;
  return fields && rule.body(fields as Record<string, unknown>)
    ? null
    : "Refused a GitHub write whose body isn't allowed";
}
