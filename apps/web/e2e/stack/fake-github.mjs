// Loaded into the e2e API process before the app: answers its calls to GitHub, and only those.
// Any repository exists with the App installed, except one whose name starts with "missing".
import { createHash } from "node:crypto";

const realFetch = globalThis.fetch;

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const idOf = (name) =>
  createHash("sha256").update(name.toLowerCase()).digest().readUIntBE(0, 5) + 1;

const PERMISSIONS = {
  actions: "read",
  checks: "read",
  contents: "write",
  deployments: "read",
  issues: "write",
  metadata: "read",
  pull_requests: "write",
};

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.github.com") return realFetch(input, init);
  const call = `${init?.method ?? "GET"} ${url.pathname}`;

  if (/^POST \/app\/installations\/\d+\/access_tokens$/.test(call)) {
    const { repositories = [], repository_ids = [], permissions } = JSON.parse(String(init?.body));
    return json(201, {
      token: `ghs_e2e_${Date.now()}`,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      permissions: { metadata: "read", ...permissions },
      repositories: [
        ...repositories.map((name) => ({ id: idOf(name), name })),
        // A source token asks by id. The name isn't needed.
        ...repository_ids.map((id) => ({ id, name: "" })),
      ],
    });
  }
  if (call === "DELETE /installation/token") return new Response(null, { status: 204 });

  if (/^GET \/repos\/[^/]+\/[^/]+\/git\/ref\/heads(?:\/|%2F).+$/.test(call)) {
    return json(200, { object: { type: "commit", sha: "a".repeat(40) } });
  }

  const [, owner, name, installation] =
    /^GET \/repos\/([^/]+)\/([^/]+)(\/installation)?$/.exec(call) ?? [];
  if (!name || name.startsWith("missing")) return json(404, { message: "Not Found" });
  if (installation) {
    return json(200, {
      id: idOf(owner),
      permissions: PERMISSIONS,
      events: ["check_suite", "deployment_status", "pull_request", "workflow_run"],
      suspended_at: null,
    });
  }
  return json(200, { id: idOf(name), name, owner: { login: owner }, default_branch: "main" });
};
