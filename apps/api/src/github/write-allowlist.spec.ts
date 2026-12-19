import { writeRefusal } from "./write-allowlist";

const R = "/repos/octo/hello";
const ref = (name: string) => JSON.stringify({ ref: name, sha: "a".repeat(40) });
const pull = (over: object) =>
  JSON.stringify({ title: "t", head: "agent-console/fix-1", base: "main", draft: true, ...over });

describe("writeRefusal", () => {
  it.each([
    ["GET", `${R}`, undefined],
    ["GET", `${R}/git/trees/abc`, undefined],
    ["POST", "/app/installations/77/access_tokens", "{}"],
    ["DELETE", "/installation/token", undefined],
    ["POST", `${R}/git/blobs`, "{}"],
    ["POST", `${R}/git/trees`, "{}"],
    ["POST", `${R}/git/commits`, "{}"],
    ["POST", `${R}/git/refs`, ref("refs/heads/agent-console/fix-abc")],
    ["POST", `${R}/pulls`, pull({})],
  ])("allows %s %s", (method, path, body) => {
    expect(writeRefusal(method, path, body)).toBeNull();
  });

  it.each([
    ["merging a pull request", "PUT", `${R}/pulls/3/merge`, "{}"],
    ["the merge endpoint", "POST", `${R}/merges`, "{}"],
    ["updating a ref", "PATCH", `${R}/git/refs/heads/main`, '{"sha":"a","force":true}'],
    ["updating our own ref", "PATCH", `${R}/git/refs/heads/agent-console/fix-1`, "{}"],
    ["deleting a ref", "DELETE", `${R}/git/refs/heads/agent-console/fix-1`, undefined],
    ["editing a pull request", "PATCH", `${R}/pulls/3`, '{"state":"closed"}'],
    ["auto-merge through GraphQL", "POST", "/graphql", "{}"],
    ["deleting the repository", "DELETE", R, undefined],
    ["a file through the contents API", "PUT", `${R}/contents/a.txt`, "{}"],
    ["another path that looks alike", "POST", `${R}/git/blobs/x`, "{}"],
    ["a review approval", "POST", `${R}/pulls/3/reviews`, '{"event":"APPROVE"}'],
    ["a comment", "POST", `${R}/issues/3/comments`, "{}"],
    ["a branch protection change", "PUT", `${R}/branches/main/protection`, "{}"],
  ])("refuses %s", (_name, method, path, body) => {
    expect(writeRefusal(method, path, body)).toMatch(/^Refused a GitHub write/);
  });

  it.each([
    ["a ref outside our prefix", `${R}/git/refs`, ref("refs/heads/main")],
    ["a tag", `${R}/git/refs`, ref("refs/tags/agent-console/v1")],
    ["a prefix trick", `${R}/git/refs`, ref("refs/heads/agent-console-evil")],
    ["a ref with dots", `${R}/git/refs`, ref("refs/heads/agent-console/../main")],
    ["no body", `${R}/git/refs`, undefined],
    ["a body that isn't JSON", `${R}/git/refs`, "refs/heads/agent-console/x"],
    ["a pull request that isn't a draft", `${R}/pulls`, pull({ draft: false })],
    ["a pull request without the draft field", `${R}/pulls`, pull({ draft: undefined })],
    ["a pull request from another branch", `${R}/pulls`, pull({ head: "main" })],
    ["a pull request from a fork", `${R}/pulls`, pull({ head: "evil:agent-console/x" })],
  ])("refuses %s", (_name, path, body) => {
    expect(writeRefusal("POST", path, body)).toMatch(/^Refused a GitHub write/);
  });
});
