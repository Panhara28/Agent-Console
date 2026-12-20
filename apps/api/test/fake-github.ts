import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Fetch } from "../src/github/github-app.client";
import { APP_EVENTS, APP_PERMISSIONS } from "../src/github/installation-rules";

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  defaultBranch: string;
  /** The newest commit of the default branch. */
  headSha: string;
  /** The files of the commit at `headSha`: path to mode and content. Only fix publishing reads them. */
  files?: Record<string, { mode: string; content: string }>;
  /** What was created through the write calls. */
  written?: {
    refs: Map<string, string>;
    pulls: {
      number: number;
      head: string;
      base: string;
      draft: boolean;
      title: string;
      body: string;
    }[];
    commits: { sha: string; tree: string; parents: string[]; message: string }[];
    /** The files of each commit created, after the change. */
    snapshots: Map<string, Record<string, { mode: string; content: string }>>;
  };
  /** Null: the App isn't installed on it. */
  installation: {
    id: number;
    permissions: Record<string, string>;
    events: string[];
    suspended_at: string | null;
  } | null;
}

/** GitHub's side of connecting a repository: and of giving a job its source token: the calls the API makes, and nothing else. */
export class FakeGitHub {
  /** "METHOD /path" of every call, in order. */
  readonly calls: string[] = [];
  /** Every credential the API sent or received. */
  readonly credentials = new Set<string>();
  /** Tokens the API gave back. */
  readonly revoked: string[] = [];
  private readonly repositories = new Map<string, FakeRepository>();
  /** For one call that went through: true replaces its answer with a 502, once. */
  loseAnswerOf: ((call: string) => boolean) | undefined;
  /** Runs before each answer. Return a Response to replace the answer. */
  intercept: ((call: string) => Response | undefined | Promise<Response | undefined>) | undefined;

  constructor(private readonly tokenPrefix = "ghs_e2e") {}

  add(over: Partial<FakeRepository> = {}): FakeRepository {
    const repository: FakeRepository = {
      id: randomInt(1, 2 ** 47),
      owner: "Octo-Org",
      name: `repo-${randomInt(1, 2 ** 47)}`,
      defaultBranch: "main",
      headSha: randomBytes(20).toString("hex"),
      installation: {
        id: randomInt(1, 2 ** 47),
        permissions: { ...APP_PERMISSIONS },
        events: [...APP_EVENTS],
        suspended_at: null,
      },
      ...over,
    };
    this.repositories.set(`${repository.owner}/${repository.name}`.toLowerCase(), repository);
    return repository;
  }

  /** The old name then answers 404, as GitHub really does for an App (smoke test, 2026-12-16). */
  rename(repository: FakeRepository, name: string): FakeRepository {
    this.repositories.delete(`${repository.owner}/${repository.name}`.toLowerCase());
    return this.add({ ...repository, name });
  }

  private readonly objects = new Map<
    string,
    | { kind: "tree"; entries: { path: string; mode: string; type: string; sha: string }[] }
    | { kind: "blob"; content: string }
    | { kind: "commit"; tree: string }
  >();

  private sha(text: string): string {
    return createHash("sha1").update(text).digest("hex");
  }

  /** Stores a directory tree for these files, and returns the root's sha. */
  private storeTree(files: Record<string, { mode: string; content: string }>, dir = ""): string {
    const entries: { path: string; mode: string; type: string; sha: string }[] = [];
    const subdirs = new Set<string>();
    for (const [path, file] of Object.entries(files)) {
      if (!path.startsWith(dir)) continue;
      const rest = path.slice(dir.length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const sha = this.sha(`blob:${file.content}`);
        this.objects.set(sha, { kind: "blob", content: file.content });
        entries.push({ path: rest, mode: file.mode, type: "blob", sha });
      } else {
        subdirs.add(rest.slice(0, slash));
      }
    }
    for (const name of subdirs) {
      entries.push({
        path: name,
        mode: "040000",
        type: "tree",
        sha: this.storeTree(files, `${dir}${name}/`),
      });
    }
    const sha = this.sha(`tree:${dir}:${JSON.stringify(entries)}`);
    this.objects.set(sha, { kind: "tree", entries });
    return sha;
  }

  private flatten(treeSha: string, dir = ""): Record<string, { mode: string; content: string }> {
    const tree = this.objects.get(treeSha);
    if (tree?.kind !== "tree") return {};
    const files: Record<string, { mode: string; content: string }> = {};
    for (const entry of tree.entries) {
      if (entry.type === "tree")
        Object.assign(files, this.flatten(entry.sha, `${dir}${entry.path}/`));
      else {
        const blob = this.objects.get(entry.sha);
        files[`${dir}${entry.path}`] = {
          mode: entry.mode,
          content: blob?.kind === "blob" ? blob.content : "",
        };
      }
    }
    return files;
  }

  /** The calls that read or write git objects, branches and pull requests. Null: not one of them. */
  private git(call: string, rawBody: unknown): Response | null {
    const matched =
      /^(GET|POST) \/repos\/([^/]+)\/([^/]+)\/(git\/commits|git\/trees|git\/blobs|git\/refs|pulls)(?:\/([0-9a-f]{40}))?$/.exec(
        call,
      );
    if (!matched) return null;
    const [, method, owner, name, what, sha] = matched;
    const repository = this.repositories.get(`${owner}/${name}`.toLowerCase());
    if (!repository) return json(404, { message: "Not Found" });
    const body = method === "POST" ? (JSON.parse(String(rawBody)) as Record<string, unknown>) : {};
    const written: NonNullable<FakeRepository["written"]> = (repository.written ??= {
      refs: new Map(),
      pulls: [],
      commits: [],
      snapshots: new Map(),
    });
    // The reviewed commit, from the files the test gave.
    if (!this.objects.has(repository.headSha)) {
      const tree = this.storeTree(repository.files ?? {});
      this.objects.set(repository.headSha, { kind: "commit", tree });
      written.snapshots.set(repository.headSha, repository.files ?? {});
    }
    if (what === "git/commits" && method === "GET") {
      const commit = sha ? this.objects.get(sha) : undefined;
      return commit?.kind === "commit"
        ? json(200, { sha, tree: { sha: commit.tree } })
        : json(404, { message: "Not Found" });
    }
    if (what === "git/trees" && method === "GET") {
      const tree = sha ? this.objects.get(sha) : undefined;
      return tree?.kind === "tree"
        ? json(200, { sha, truncated: false, tree: tree.entries })
        : json(404, { message: "Not Found" });
    }
    if (what === "git/blobs") {
      const content = Buffer.from(String(body.content), "base64").toString("utf8");
      const blob = this.sha(`blob:${content}`);
      this.objects.set(blob, { kind: "blob", content });
      return json(201, { sha: blob });
    }
    if (what === "git/trees") {
      let files = this.flatten(String(body.base_tree));
      for (const entry of body.tree as { path: string; mode: string; sha: string | null }[]) {
        if (entry.sha === null) {
          files = Object.fromEntries(Object.entries(files).filter(([path]) => path !== entry.path));
        } else {
          const blob = this.objects.get(entry.sha);
          files[entry.path] = {
            mode: entry.mode,
            content: blob?.kind === "blob" ? blob.content : "",
          };
        }
      }
      return json(201, { sha: this.storeTree(files) });
    }
    if (what === "git/commits") {
      const tree = String(body.tree);
      const commit = this.sha(`commit:${tree}:${String(body.message)}:${written.commits.length}`);
      this.objects.set(commit, { kind: "commit", tree });
      written.commits.push({
        sha: commit,
        tree,
        parents: body.parents as string[],
        message: String(body.message),
      });
      written.snapshots.set(commit, this.flatten(tree));
      return json(201, { sha: commit });
    }
    if (what === "git/refs") {
      const ref = String(body.ref);
      if (written.refs.has(ref)) return json(422, { message: "Reference already exists" });
      written.refs.set(ref, String(body.sha));
      return json(201, { ref, object: { sha: String(body.sha) } });
    }
    if (method === "GET") {
      return json(
        200,
        written.pulls.map((pull) => ({
          number: pull.number,
          html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}`,
          draft: pull.draft,
          head: { ref: pull.head },
        })),
      );
    }
    const number = written.pulls.length + 1;
    const pull = {
      number,
      head: String(body.head),
      base: String(body.base),
      draft: body.draft === true,
      title: String(body.title),
      body: String(body.body),
    };
    written.pulls.push(pull);
    return json(201, {
      number,
      html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}`,
      draft: pull.draft,
      head: { ref: pull.head },
    });
  }

  /** The repository GitHub knows under this id. */
  repositoryOf(id: number): FakeRepository | undefined {
    return [...this.repositories.values()].find((repository) => repository.id === id);
  }

  readonly fetch: Fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const call = `${init?.method} ${pathname}`;
    this.calls.push(call);
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    this.credentials.add(authorization.replace(/^bearer /i, ""));
    const replaced = await this.intercept?.(call);
    if (replaced) return replaced;
    const issuing = /^POST \/app\/installations\/(\d+)\/access_tokens$/.exec(call);
    if (issuing) {
      const {
        repositories = [],
        repository_ids: ids = [],
        permissions,
      } = JSON.parse(String(init?.body)) as {
        repositories?: string[];
        repository_ids?: number[];
        permissions?: Record<string, string>;
      };
      const covered = [...this.repositories.values()].filter(
        (r) =>
          r.installation?.id === Number(issuing[1]) &&
          (ids.includes(r.id) ||
            repositories.some((name) => name.toLowerCase() === r.name.toLowerCase())),
      );
      if (covered.length !== repositories.length + ids.length)
        return json(422, { message: "Unprocessable" });
      const token = `${this.tokenPrefix}-${randomInt(1, 2 ** 47)}`;
      this.credentials.add(token);
      return json(201, {
        token,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        permissions: { metadata: "read", ...permissions },
        repositories: covered.map(({ id, name }) => ({ id, name })),
      });
    }
    if (call === "DELETE /installation/token") {
      this.revoked.push(authorization.replace(/^bearer /i, ""));
      return new Response(null, { status: 204 });
    }
    const written = this.git(call, init?.body);
    if (written) {
      // The call happened, but the answer is lost on the way back.
      if (this.loseAnswerOf?.(call)) {
        this.loseAnswerOf = undefined;
        return json(502, { message: "Bad Gateway" });
      }
      return written;
    }
    const [, owner, name, rest] =
      /^GET \/repos\/([^/]+)\/([^/]+)(\/installation|\/git\/ref\/heads%2F[^/]+)?$/.exec(call) ?? [];
    const repository = this.repositories.get(`${owner}/${name}`.toLowerCase());
    if (!repository) return json(404, { message: "Not Found" });
    if (rest?.startsWith("/git/ref/")) {
      return rest.endsWith(`%2F${encodeURIComponent(repository.defaultBranch)}`)
        ? json(200, { object: { type: "commit", sha: repository.headSha } })
        : json(404, { message: "Not Found" });
    }
    if (rest) {
      return repository.installation
        ? json(200, repository.installation)
        : json(404, { message: "Not Found" });
    }
    return json(200, {
      id: repository.id,
      name: repository.name,
      owner: { login: repository.owner },
      default_branch: repository.defaultBranch,
    });
  };
}

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
